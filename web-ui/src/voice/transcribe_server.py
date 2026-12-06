"""Long-lived transcription worker: loads the Whisper model once and serves JSON lines.

stdin:  {"id": "...", "path": "/tmp/...", "prompt": "...", "allowEmpty": true}
stdout: {"ready": true, "model": "..."} once, then {"id": "...", "text": "...", "duration": 1.2} or {"id": "...", "error": "..."}
"""
import json
import os
import resource
import sys

BASE_PROMPT = ('Conversa em português brasileiro sobre projetos de software: Codex, Claude, Harness, VPS, '
               'deploy, Docker, container, GitHub, commit, APK, Android, servidor, API, front-end, back-end.')


def reply(data):
    sys.stdout.write(json.dumps(data, ensure_ascii=False) + '\n')
    sys.stdout.flush()


def main():
    resource.setrlimit(resource.RLIMIT_AS, (6 * 1024 ** 3, 6 * 1024 ** 3))
    from faster_whisper import WhisperModel
    from faster_whisper.audio import decode_audio

    model_path = sys.argv[1]
    threads = int(os.environ.get('VOICE_THREADS', '3'))
    model = WhisperModel(model_path, device='cpu', compute_type='int8', cpu_threads=threads, num_workers=1, local_files_only=True)
    reply({'ready': True, 'model': os.path.basename(model_path.rstrip('/'))})

    for line in sys.stdin:
        try:
            job = json.loads(line)
        except ValueError:
            continue
        job_id = job.get('id', '')
        try:
            audio = decode_audio(job['path'], sampling_rate=16000)
            duration = len(audio) / 16000
            if duration > 181:
                raise ValueError('O limite é de 3 minutos por áudio. Divida a mensagem em partes.')
            if duration < 0.3:
                if job.get('allowEmpty'):
                    reply({'id': job_id, 'text': '', 'duration': duration})
                    continue
                raise ValueError('O áudio é muito curto. Grave sua mensagem novamente.')
            prompt = BASE_PROMPT
            extra = str(job.get('prompt') or '').strip()
            if extra:
                prompt = (BASE_PROMPT + ' ' + extra)[-800:]
            segments, _ = model.transcribe(
                audio, language='pt', beam_size=3, temperature=0,
                vad_filter=True, vad_parameters={'threshold': 0.35, 'min_silence_duration_ms': 600, 'speech_pad_ms': 400},
                condition_on_previous_text=False, initial_prompt=prompt,
            )
            text = ' '.join(segment.text.strip() for segment in segments).strip()
            if not text and not job.get('allowEmpty'):
                raise ValueError('Não identifiquei fala neste áudio. Aproxime o microfone e tente novamente.')
            reply({'id': job_id, 'text': text, 'duration': duration})
        except ValueError as exc:
            reply({'id': job_id, 'error': str(exc)})
        except Exception:
            reply({'id': job_id, 'error': 'Não foi possível processar este áudio. Tente gravar novamente.'})


if __name__ == '__main__':
    main()
