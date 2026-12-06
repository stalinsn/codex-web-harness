"""Long-lived image worker: background removal (rembg), 4x upscaling (Swin2SR, tiled) and OCR (Tesseract).

stdin:  {"id": "...", "op": "remove-bg"|"upscale"|"ocr", "in": "/path", "out": "/path.png", "quality": "fast"|"fine"}
stdout: {"ready": true} once, then {"id": "...", "ok": true, ...} / {"id": "...", "progress": 0.4} / {"id": "...", "error": "..."}
"""
import json
import os
import subprocess
import sys
import warnings

warnings.filterwarnings('ignore')
MODELS = sys.argv[1]
os.environ.setdefault('U2NET_HOME', os.path.join(MODELS, 'rembg'))
MAX_UPSCALE_SIDE = 640
MAX_PIXELS = 40_000_000


def reply(data):
    sys.stdout.write(json.dumps(data, ensure_ascii=False) + '\n')
    sys.stdout.flush()


def main():
    import numpy as np
    from PIL import Image, ImageOps

    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    sessions = {}
    upscaler = {}

    def open_image(path):
        image = Image.open(path)
        image = ImageOps.exif_transpose(image)
        return image

    def remove_bg(job):
        from rembg import new_session, remove
        name = 'birefnet-general-lite' if job.get('quality') == 'fine' else 'isnet-general-use'
        if name not in sessions:
            sessions[name] = new_session(name)
        image = open_image(job['in']).convert('RGB')
        result = remove(image, session=sessions[name], post_process_mask=True)
        bbox = result.getbbox()
        if job.get('crop', True) and bbox:
            result = result.crop(bbox)
        result.save(job['out'], 'PNG', optimize=True)
        return {'width': result.width, 'height': result.height}

    def upscale(job):
        import onnxruntime as ort
        if 'session' not in upscaler:
            options = ort.SessionOptions()
            options.intra_op_num_threads = 3
            upscaler['session'] = ort.InferenceSession(os.path.join(MODELS, 'swin2sr/onnx/model.onnx'), options, providers=['CPUExecutionProvider'])
        session = upscaler['session']
        image = open_image(job['in'])
        alpha = image.getchannel('A') if image.mode in ('RGBA', 'LA') else None
        rgb = image.convert('RGB')
        if max(rgb.size) > MAX_UPSCALE_SIDE:
            raise ValueError(f'Para ampliar, use imagens de até {MAX_UPSCALE_SIDE}px no lado maior (esta tem {max(rgb.size)}px).')
        source = np.asarray(rgb, dtype=np.float32) / 255.0
        h, w, _ = source.shape
        tile, pad, scale = 128, 8, 4
        output = np.zeros((h * scale, w * scale, 3), dtype=np.float32)
        tiles = [(y, x) for y in range(0, h, tile) for x in range(0, w, tile)]
        for index, (y, x) in enumerate(tiles):
            y0, x0 = max(0, y - pad), max(0, x - pad)
            y1, x1 = min(h, y + tile + pad), min(w, x + tile + pad)
            region = source[y0:y1, x0:x1]
            # Swin2SR needs sides that are multiples of its window (8): pad by mirroring, crop later.
            ph, pw = (-region.shape[0]) % 8, (-region.shape[1]) % 8
            if ph or pw:
                region = np.pad(region, ((0, ph), (0, pw), (0, 0)), mode='reflect' if min(region.shape[:2]) > max(ph, pw) else 'edge')
            patch = region.transpose(2, 0, 1)[None]
            result = session.run(None, {session.get_inputs()[0].name: patch})[0][0].transpose(1, 2, 0)
            ty, tx = (y - y0) * scale, (x - x0) * scale
            th, tw = min(tile, h - y) * scale, min(tile, w - x) * scale
            output[y * scale:y * scale + th, x * scale:x * scale + tw] = result[ty:ty + th, tx:tx + tw]
            reply({'id': job['id'], 'progress': round((index + 1) / len(tiles), 3)})
        result = Image.fromarray((np.clip(output, 0, 1) * 255).round().astype(np.uint8))
        if alpha is not None:
            result.putalpha(alpha.resize(result.size, Image.LANCZOS))
        result.save(job['out'], 'PNG', optimize=True)
        return {'width': result.width, 'height': result.height}

    def ocr(job):
        image = open_image(job['in']).convert('L')
        if max(image.size) < 1200:  # small screenshots read better when enlarged
            factor = 1200 / max(image.size)
            image = image.resize((int(image.width * factor), int(image.height * factor)), Image.LANCZOS)
        temp = job['out'] + '.png'
        image.save(temp)
        try:
            run = subprocess.run(['tesseract', temp, '-', '-l', 'por+eng', '--psm', '3'], capture_output=True, text=True, timeout=120)
        finally:
            os.remove(temp)
        text = run.stdout.strip()
        return {'text': text}

    reply({'ready': True})
    operations = {'remove-bg': remove_bg, 'upscale': upscale, 'ocr': ocr}
    for line in sys.stdin:
        try:
            job = json.loads(line)
        except ValueError:
            continue
        try:
            operation = operations.get(job.get('op'))
            if not operation:
                raise ValueError('Operação desconhecida.')
            reply({'id': job.get('id', ''), 'ok': True, **operation(job)})
        except ValueError as exc:
            reply({'id': job.get('id', ''), 'error': str(exc)})
        except Exception as exc:  # noqa: BLE001
            reply({'id': job.get('id', ''), 'error': f'Não foi possível processar a imagem ({type(exc).__name__}).'})


if __name__ == '__main__':
    main()
