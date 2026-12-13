"""ワークフロー雛形（API形式JSON）に値を流し込み、LoRAを差し込む。

ノードはIDではなくタイトルで探す（UIでノードのタイトルを付けておく）:
  POSITIVE  … ポジティブの CLIPTextEncode など（inputs.text）
  NEGATIVE  … ネガティブ（任意）
  SAMPLER   … KSampler など（seed / noise_seed, steps, cfg, sampler_name, scheduler）
  LATENT    … EmptyLatentImage など（width, height, batch_size）（任意）
  CHECKPOINT… CheckpointLoaderSimple（ckpt_name）や UNETLoader（unet_name）（任意。無ければ class_type で探す）

LoRAは SAMPLER の model 入力と POSITIVE の clip 入力の参照元を調べ、
その間に LoraLoader を鎖状に差し込んで、元の参照をすべて付け替える。
"""
import copy
import random
import re
from gen import spectrum as spectrum_mod
from core.i18n import tr

LORA_RE = re.compile(r"<lora:([^:>]+)(?::\s*([-\d.]+))?(?::\s*([-\d.]+))?\s*>", re.I)
LORA_PREFIX = "hub_lora_"


class WorkflowError(Exception):
    pass


def find_title(wf, title):
    for k, v in wf.items():
        if str(v.get("_meta", {}).get("title", "")).strip().upper() == title:
            return k
    return None


def need(wf, title):
    k = find_title(wf, title)
    if k is None:
        raise WorkflowError(tr("server.workflow.workflowHasNoNodeTitled", title=title))
    return k


def tidy(text):
    text = re.sub(r"\s*,\s*(,\s*)+", ", ", text)
    text = re.sub(r"^[\s,]+|[\s,]+$", "", text)
    return re.sub(r"[ \t]{2,}", " ", text)


def parse_loras(text):
    """<lora:name:w[:wclip]> を抜き出し、(残りのテキスト, [(name, w, wclip)]) を返す"""
    found = []

    def rep(m):
        w = float(m.group(2)) if m.group(2) else 1.0
        wc = float(m.group(3)) if m.group(3) else w
        found.append((m.group(1).strip(), w, wc))
        return ""

    return tidy(LORA_RE.sub(rep, text or "")), found


def _norm(s):
    s = s.replace("\\", "/")
    return re.sub(r"\.(safetensors|ckpt|pt|bin)$", "", s, flags=re.I).lower()


def _loose(s):
    """名前のゆるい形: 末尾の _<CivitaiのバージョンID> を外し、記号と大文字小文字の違いを無視"""
    s = _norm(s).split("/")[-1]
    s = re.sub(r"_\d{5,}$", "", s)
    return re.sub(r"[^0-9a-z\u3040-\u30ff\u3400-\u9fff]", "", s)


def resolve_lora(name, available):
    n = _norm(name)
    for a in available:
        if _norm(a) == n:
            return a
    # sub/foo のようにフォルダを途中から書いたとき（1つに決まるときだけ）
    tails = [a for a in available if _norm(a).endswith("/" + n)]
    if len(tails) == 1:
        return tails[0]
    if tails:
        return None
    base = n.split("/")[-1]
    # ファイル名だけの一致は、別々のフォルダに同じ名前があるときは決めない（違う LoRA を掛けないように）
    by_base = [a for a in available if _norm(a).split("/")[-1] == base]
    if len(by_base) == 1:
        return by_base[0]
    if by_base:
        return None
    # StabilityMatrix が付ける _1234567 の違いや、- と _ の違いなど（1つに決まるときだけ）
    loose = _loose(name)
    hits = [a for a in available if _loose(a) == loose]
    return hits[0] if len(hits) == 1 else None


LOADER_KEYS = (
    ("CheckpointLoaderSimple", "ckpt_name"),
    ("UNETLoader", "unet_name"),
    ("UnetLoaderGGUF", "unet_name"),
    ("DiffusionModelLoader", "unet_name"),
)


def model_loader_info(wf):
    """ワークフローのモデル読み込みノードを探し、(node_id, class_type, input_key) を返す"""
    for title in ("CHECKPOINT", "MODEL", "UNET"):
        nid = find_title(wf, title)
        if nid is None:
            continue
        node = wf[nid]
        cls = node.get("class_type", "")
        inp = node.get("inputs") or {}
        for key in ("ckpt_name", "unet_name"):
            if key in inp:
                return nid, cls, key
    for cls, key in LOADER_KEYS:
        for nid, node in wf.items():
            if node.get("class_type") == cls and key in (node.get("inputs") or {}):
                return nid, cls, key
    return None, None, None


def vae_loader_info(wf):
    """ワークフローの VAE 読み込みノードを探し、(node_id, class_type, input_key) を返す"""
    nid = find_title(wf, "VAE")
    if nid is not None and "vae_name" in (wf[nid].get("inputs") or {}):
        return nid, wf[nid].get("class_type", ""), "vae_name"
    for nid, node in wf.items():
        if node.get("class_type") == "VAELoader" and "vae_name" in (node.get("inputs") or {}):
            return nid, "VAELoader", "vae_name"
    return None, None, None


def clip_loader_info(wf):
    """ワークフローの Text Encoder / CLIP 読み込みノードを探し、(node_id, class_type, input_key) を返す"""
    for title in ("CLIP", "TEXT_ENCODER", "TEXT ENCODER"):
        nid = find_title(wf, title)
        if nid is not None and "clip_name" in (wf[nid].get("inputs") or {}):
            return nid, wf[nid].get("class_type", ""), "clip_name"
    for nid, node in wf.items():
        if node.get("class_type") == "CLIPLoader" and "clip_name" in (node.get("inputs") or {}):
            return nid, "CLIPLoader", "clip_name"
    return None, None, None


def _set(inputs, key, value):
    if value is not None and key in inputs and not isinstance(inputs[key], list):
        inputs[key] = value
        return True
    return False


def _find_vae_ref(wf):
    """ワークフロー内で最終的に使われている VAE 出力参照 [node_id, slot] を返す"""
    for nid, node in wf.items():
        if node.get("class_type") == "VAEDecode":
            ref = (node.get("inputs") or {}).get("vae")
            if isinstance(ref, list) and len(ref) == 2:
                return list(ref)
    vid, _vcls, _vkey = vae_loader_info(wf)
    if vid is not None:
        return [vid, 0]
    ck, cls, _ck_key = model_loader_info(wf)
    if ck is not None and cls == "CheckpointLoaderSimple":
        return [ck, 2]
    for nid, node in wf.items():
        ref = (node.get("inputs") or {}).get("vae")
        if isinstance(ref, list) and len(ref) == 2:
            return list(ref)
    return None


def _is_referenced(wf, target_id, exclude_ids=()):
    ex = set(exclude_ids)
    for nid, node in wf.items():
        if nid in ex:
            continue
        for val in (node.get("inputs") or {}).values():
            if isinstance(val, list) and len(val) == 2 and str(val[0]) == str(target_id):
                return True
    return False


def build_workflow(template, p, available_loras):
    wf = copy.deepcopy(template)
    pos_id = need(wf, "POSITIVE")
    smp_id = need(wf, "SAMPLER")

    text, loras = parse_loras(p.get("positive", ""))
    wf[pos_id]["inputs"]["text"] = text
    neg_id = find_title(wf, "NEGATIVE")
    if neg_id:
        wf[neg_id]["inputs"]["text"] = parse_loras(p.get("negative", ""))[0]

    seed = p.get("seed")
    if seed is None or seed < 0:
        seed = random.randint(0, 2**32 - 1)
    si = wf[smp_id]["inputs"]
    _set(si, "seed", seed) or _set(si, "noise_seed", seed)
    _set(si, "steps", p.get("steps"))
    _set(si, "cfg", p.get("cfg"))
    _set(si, "sampler_name", p.get("sampler_name") or None)
    _set(si, "scheduler", p.get("scheduler") or None)

    if p.get("checkpoint"):
        ck, _cls, ck_key = model_loader_info(wf)
        if ck is None:
            raise WorkflowError(tr("server.workflow.workflowHasNoNodeLoads"))
        wf[ck]["inputs"][ck_key] = p["checkpoint"]

    if p.get("vae"):
        vid, _vcls, vkey = vae_loader_info(wf)
        if vid is not None:
            wf[vid]["inputs"][vkey] = p["vae"]
        else:
            # チェックポイント内蔵のVAEを使う雛形（SDXLなど）: VAELoader を足して、vae 入力をすべて付け替える
            wf["hub_vae"] = {"class_type": "VAELoader", "inputs": {"vae_name": p["vae"]}, "_meta": {"title": "VAE"}}
            for nid, node in wf.items():
                ins = node.get("inputs") or {}
                if nid != "hub_vae" and isinstance(ins.get("vae"), list):
                    ins["vae"] = ["hub_vae", 0]

    if p.get("text_encoder"):
        cid, _ccls, ckey = clip_loader_info(wf)
        if cid is not None:
            wf[cid]["inputs"][ckey] = p["text_encoder"]

    mode = (p.get("mode") or "txt2img").lower()
    comfy_img = p.get("comfy_input_image")
    comfy_mask = p.get("comfy_mask_image")
    if mode in ("img2img", "inpaint") and comfy_img:
        vae_ref = _find_vae_ref(wf)
        if not vae_ref:
            raise WorkflowError(tr("server.workflow.workflowHasNoVAEConnection"))
        wf["hub_load_img"] = {
            "class_type": "LoadImage",
            "inputs": {"image": comfy_img},
            "_meta": {"title": "Hub Input Image"},
        }
        img_ref = ["hub_load_img", 0]
        scale_to = p.get("comfy_scale_to")
        if isinstance(scale_to, (list, tuple)) and len(scale_to) == 2 and scale_to[0] and scale_to[1]:
            wf["hub_scale_img"] = {
                "class_type": "ImageScale",
                "inputs": {
                    "image": img_ref,
                    "upscale_method": "lanczos",
                    "width": int(scale_to[0]),
                    "height": int(scale_to[1]),
                    "crop": "disabled",
                },
                "_meta": {"title": "Hub Scale Image"},
            }
            img_ref = ["hub_scale_img", 0]

        wf["hub_vae_enc"] = {
            "class_type": "VAEEncode",
            "inputs": {"pixels": img_ref, "vae": vae_ref},
            "_meta": {"title": "Hub VAE Encode"},
        }
        lat_ref = ["hub_vae_enc", 0]

        if mode == "inpaint" and comfy_mask:
            wf["hub_load_mask"] = {
                "class_type": "LoadImageMask",
                "inputs": {"image": comfy_mask, "channel": "red"},
                "_meta": {"title": "Hub Input Mask"},
            }
            wf["hub_noise_mask"] = {
                "class_type": "SetLatentNoiseMask",
                "inputs": {"samples": lat_ref, "mask": ["hub_load_mask", 0]},
                "_meta": {"title": "Hub Latent Noise Mask"},
            }
            lat_ref = ["hub_noise_mask", 0]

        bsz = int(p.get("batch_size") or 1)
        if bsz > 1:
            wf["hub_repeat_lat"] = {
                "class_type": "RepeatLatentBatch",
                "inputs": {"samples": lat_ref, "amount": bsz},
                "_meta": {"title": "Hub Batch Repeat"},
            }
            lat_ref = ["hub_repeat_lat", 0]

        old_lat = find_title(wf, "LATENT")
        if "latent_image" in si:
            si["latent_image"] = lat_ref
        if old_lat and not _is_referenced(wf, old_lat, exclude_ids=(old_lat,)):
            wf.pop(old_lat, None)

        denoise = p.get("denoise")
        if denoise is not None:
            _set(si, "denoise", max(0.0, min(1.0, float(denoise))))
    else:
        lat_id = find_title(wf, "LATENT")
        if lat_id:
            _set(wf[lat_id]["inputs"], "width", p.get("width"))
            _set(wf[lat_id]["inputs"], "height", p.get("height"))
            _set(wf[lat_id]["inputs"], "batch_size", p.get("batch_size"))
        if p.get("denoise") is not None:
            _set(si, "denoise", max(0.0, min(1.0, float(p["denoise"]))))

    used, missing = [], []
    if loras:
        model_ref = si.get("model")
        clip_ref = wf[pos_id]["inputs"].get("clip")
        if not isinstance(model_ref, list):
            raise WorkflowError(tr("server.workflow.samplerSModelInputNot"))
        clip_ref = clip_ref if isinstance(clip_ref, list) else None
        cur_m, cur_c = list(model_ref), (list(clip_ref) if clip_ref else None)

        for i, (name, w, wc) in enumerate(loras):
            real = resolve_lora(name, available_loras)
            if not real:
                missing.append(name)
                continue
            nid = f"{LORA_PREFIX}{i}"
            if cur_c:
                wf[nid] = {"class_type": "LoraLoader",
                           "inputs": {"lora_name": real, "strength_model": w, "strength_clip": wc,
                                      "model": cur_m, "clip": cur_c},
                           "_meta": {"title": f"LoRA {name}"}}
                cur_m, cur_c = [nid, 0], [nid, 1]
            else:
                wf[nid] = {"class_type": "LoraLoaderModelOnly",
                           "inputs": {"lora_name": real, "strength_model": w, "model": cur_m},
                           "_meta": {"title": f"LoRA {name}"}}
                cur_m = [nid, 0]
            used.append({"name": real, "weight": w, "weight_clip": wc})

        if used:
            for k, v in wf.items():
                if k.startswith(LORA_PREFIX):
                    continue
                for key, val in v.get("inputs", {}).items():
                    if val == model_ref:
                        v["inputs"][key] = cur_m
                    elif clip_ref and val == clip_ref:
                        v["inputs"][key] = cur_c

    # ClipSkip: POSITIVE の clip 入力の手前に CLIPSetLastLayer を挟む（LoRA の後ろ）。A1111 の N は -N 層。
    # 1 は挟まない（SDXL は ComfyUI も A1111 系も、もともと最後から 2 番目の層を使う。-1 を挟むと SDXL は真っ黒になる）
    clip_skip = int(p.get("clip_skip") or 1)
    cs_ref = wf[pos_id]["inputs"].get("clip")
    if clip_skip >= 2 and isinstance(cs_ref, list):
        cs_ref = list(cs_ref)
        for v in wf.values():
            ins = v.get("inputs") or {}
            for key, val in ins.items():
                if val == cs_ref:
                    ins[key] = ["hub_clip_skip", 0]
        wf["hub_clip_skip"] = {
            "class_type": "CLIPSetLastLayer",
            "inputs": {"clip": cs_ref, "stop_at_clip_layer": -clip_skip},
            "_meta": {"title": "Hub Clip Skip"},
        }

    # Spectrum（高速化）: SAMPLER の model 入力の手前に SpectrumSDXL を挟む（LoRA の後ろ）
    spectrum_used = False
    sp_inputs = spectrum_mod.comfy_inputs(p.get("spectrum"), int(si.get("steps") or 0)) if p.get("spectrum") else None
    if sp_inputs and isinstance(si.get("model"), list):
        wf["hub_spectrum"] = {
            "class_type": spectrum_mod.COMFY_NODE,
            "inputs": {"model": list(si["model"]), **sp_inputs},
            "_meta": {"title": "Hub Spectrum"},
        }
        si["model"] = ["hub_spectrum", 0]
        spectrum_used = True

    # 本保存はハブ側でやるので、ComfyUI側は一時保存（PreviewImage）にする
    save_nodes = []
    for k, v in wf.items():
        if v.get("class_type") in ("SaveImage", "PreviewImage") and isinstance(v.get("inputs", {}).get("images"), list):
            wf[k] = {"class_type": "PreviewImage", "inputs": {"images": v["inputs"]["images"]},
                     "_meta": v.get("_meta", {})}
            save_nodes.append(k)

    return wf, {"seed": seed, "loras": used, "missing": missing, "save_nodes": save_nodes,
                "spectrum": spectrum_used}
