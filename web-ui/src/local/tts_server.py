"""Long-lived Piper text-to-speech worker. Voices load once and stay in memory.

stdin:  {"id": "...", "text": "...", "voice": "pt_BR-faber-medium", "speed": 1.0, "out": "/tmp/....ogg"}
stdout: {"ready": true} once, then {"id": "...", "ok": true, "seconds": 3.2} or {"id": "...", "error": "..."}
Audio is written as Ogg/Opus (small enough for mobile data).
"""
import io
import json
import os
import sys
import warnings
import wave

warnings.filterwarnings('ignore')
VOICE_DIR = sys.argv[1]


def reply(data):
    sys.stdout.write(json.dumps(data, ensure_ascii=False) + '\n')
    sys.stdout.flush()


def main():
    import av
    import numpy as np
    from piper import PiperVoice, SynthesisConfig

    voices = {}
    kokoro = {}

    def kokoro_pcm(name, text, speed):
        # Kokoro voices are named "kokoro-<voice>"; 24 kHz float output.
        if 'model' not in kokoro:
            from kokoro_onnx import Kokoro
            base = os.path.join(os.path.dirname(VOICE_DIR.rstrip('/')), 'kokoro')
            kokoro['model'] = Kokoro(os.path.join(base, 'kokoro-v1.0.onnx'), os.path.join(base, 'voices-v1.0.bin'))
        samples, rate = kokoro['model'].create(text, voice=name[len('kokoro-'):], speed=speed, lang='pt-br')
        return (np.clip(samples, -1, 1) * 32767).astype(np.int16), rate

    def voice(name):
        if name not in voices:
            path = os.path.join(VOICE_DIR, f'{name}.onnx')
            if not os.path.isfile(path):
                raise ValueError('Voz não encontrada.')
            voices[name] = PiperVoice.load(path)
        return voices[name]

    reply({'ready': True})
    for line in sys.stdin:
        try:
            job = json.loads(line)
        except ValueError:
            continue
        job_id = job.get('id', '')
        try:
            text = str(job.get('text') or '').strip()[:4000]
            if not text:
                raise ValueError('Texto vazio.')
            speed = min(2.0, max(0.5, float(job.get('speed') or 1.0)))
            name = str(job.get('voice') or 'pt_BR-faber-medium')
            if name.startswith('kokoro-'):
                pcm, rate = kokoro_pcm(name, text, speed)
            else:
                selected = voice(name)
                buffer = io.BytesIO()
                with wave.open(buffer, 'wb') as wav:
                    selected.synthesize_wav(text, wav, syn_config=SynthesisConfig(length_scale=1.0 / speed))
                buffer.seek(0)
                with wave.open(buffer, 'rb') as wav:
                    rate = wav.getframerate()
                    pcm = np.frombuffer(wav.readframes(wav.getnframes()), dtype=np.int16)
            seconds = len(pcm) / rate
            with av.open(job['out'], 'w', format='ogg') as container:
                stream = container.add_stream('libopus', rate=48000)
                stream.bit_rate = 32000
                stream.layout = 'mono'
                frame = av.AudioFrame.from_ndarray(pcm.reshape(1, -1), format='s16', layout='mono')
                frame.sample_rate = rate
                resampler = av.AudioResampler(format='s16', layout='mono', rate=48000)
                for resampled in resampler.resample(frame) + resampler.resample(None):
                    for packet in stream.encode(resampled):
                        container.mux(packet)
                for packet in stream.encode(None):
                    container.mux(packet)
            reply({'id': job_id, 'ok': True, 'seconds': round(seconds, 2)})
        except ValueError as exc:
            reply({'id': job_id, 'error': str(exc)})
        except Exception as exc:  # noqa: BLE001
            reply({'id': job_id, 'error': f'Não foi possível gerar o áudio ({type(exc).__name__}).'})


if __name__ == '__main__':
    main()
