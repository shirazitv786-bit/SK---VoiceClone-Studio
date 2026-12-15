#!/usr/bin/env python3
"""
Kokoro Voices runner for SK - VoiceClone Studio.

Generates speech with the Kokoro-82M v1.0 model (Apache-2.0) via the
kokoro-onnx package. CPU only, no GPU required, preset voices only
(no cloning). Mirrors the tts_runner.py CLI style:

Usage:
    python kokoro_runner.py "<text or path_to_text_file>" "<voice_id>" [lang] [output_path] [options_json]

Example:
    python kokoro_runner.py "Hello world" "af_heart" en-us output.mp3 '{"speed": 1.0, "pause": 0.22}'

Options JSON:
    speed  - speaking speed multiplier (0.5 - 2.0, default 1.0)
    pause  - silence in seconds inserted between text chunks (default 0.22)

Model files (kokoro-v1.0.onnx + voices-v1.0.bin) live in models/kokoro/
next to this script (override with the KOKORO_MODELS_DIR env var). They are
downloaded into the Docker/Railpack image at build time; if they are missing
at runtime this runner downloads them from the kokoro-onnx GitHub release
(atomic rename + lock file, so parallel first-runs cannot corrupt them).
"""

import os
import sys
import re
import json
import time
import shutil
import subprocess
import urllib.request

# Voice prefix -> kokoro-onnx language code
LANG_BY_PREFIX = {
    "af": "en-us", "am": "en-us",   # American English
    "bf": "en-gb", "bm": "en-gb",   # British English
    "ef": "es", "em": "es",         # Spanish
    "ff": "fr-fr",                  # French
    "hf": "hi", "hm": "hi",         # Hindi
    "if": "it", "im": "it",         # Italian
    "jf": "ja", "jm": "ja",         # Japanese
    "pf": "pt-br", "pm": "pt-br",   # Brazilian Portuguese
    "zf": "zh", "zm": "zh",         # Mandarin Chinese
}

MODEL_FILES = {
    "kokoro-v1.0.onnx": "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx",
    "voices-v1.0.bin": "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin",
}

# Minimum plausible sizes, so a truncated/HTML error page is never accepted
MIN_MODEL_SIZES = {
    "kokoro-v1.0.onnx": 100 * 1024 * 1024,
    "voices-v1.0.bin": 10 * 1024 * 1024,
}

MAX_CHUNK_CHARS = 450


def get_models_dir():
    override = os.environ.get("KOKORO_MODELS_DIR")
    if override:
        return os.path.abspath(override)
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "models", "kokoro")


def _model_file_ok(path, filename):
    return os.path.isfile(path) and os.path.getsize(path) >= MIN_MODEL_SIZES.get(filename, 1)


def _download_file(url, dest_path):
    """Download to a temp .part file, then atomically rename into place."""
    part_path = "{}.part.{}".format(dest_path, os.getpid())
    req = urllib.request.Request(url, headers={"User-Agent": "SK-VoiceClone-Studio/kokoro-runner"})
    with urllib.request.urlopen(req, timeout=600) as resp, open(part_path, "wb") as out:
        shutil.copyfileobj(resp, out, length=1024 * 1024)
    os.replace(part_path, dest_path)


def ensure_model_files(models_dir):
    """Make sure both model files exist, downloading them if needed.

    A lock file serializes concurrent first-runs; waiters re-check the files
    after the lock clears instead of downloading a second copy.
    """
    os.makedirs(models_dir, exist_ok=True)
    missing = [name for name in MODEL_FILES if not _model_file_ok(os.path.join(models_dir, name), name)]
    if not missing:
        return

    lock_path = os.path.join(models_dir, ".download.lock")
    lock_fd = None
    deadline = time.time() + 900  # wait up to 15 min for a parallel download
    while time.time() < deadline:
        try:
            lock_fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            break
        except FileExistsError:
            # Another process is downloading; wait, then re-check
            time.sleep(2)
            missing = [name for name in MODEL_FILES if not _model_file_ok(os.path.join(models_dir, name), name)]
            if not missing:
                return
            # Steal a stale lock (crashed downloader) older than 15 minutes
            try:
                if time.time() - os.path.getmtime(lock_path) > 900:
                    os.unlink(lock_path)
            except OSError:
                pass

    if lock_fd is None:
        raise RuntimeError("Timed out waiting for Kokoro model download lock.")

    try:
        for name in MODEL_FILES:
            dest = os.path.join(models_dir, name)
            if _model_file_ok(dest, name):
                continue
            print("[Kokoro] Downloading {} ...".format(name), flush=True)
            _download_file(MODEL_FILES[name], dest)
            if not _model_file_ok(dest, name):
                raise RuntimeError("Downloaded {} looks truncated ({} bytes).".format(name, os.path.getsize(dest)))
            print("[Kokoro] Downloaded {} ({} bytes).".format(name, os.path.getsize(dest)), flush=True)
    finally:
        try:
            os.close(lock_fd)
        except OSError:
            pass
        try:
            os.unlink(lock_path)
        except OSError:
            pass


def split_into_chunks(text, max_chars=MAX_CHUNK_CHARS):
    """Split text into sentence-packed chunks of at most max_chars.

    Very long sentences are hard-split on word boundaries so no single
    kokoro-onnx call gets an oversized input.
    """
    # Normalize whitespace, keep paragraph breaks as sentence boundaries
    cleaned = re.sub(r"[ \t]+", " ", text.replace("\r\n", "\n")).strip()
    sentences = []
    for paragraph in re.split(r"\n+", cleaned):
        paragraph = paragraph.strip()
        if not paragraph:
            continue
        # Split after sentence-ending punctuation (incl. Urdu/Hindi danda)
        parts = re.split(r"(?<=[.!?।…])\s+", paragraph)
        for part in parts:
            part = part.strip()
            if part:
                sentences.append(part)

    chunks = []
    current = ""
    for sentence in sentences:
        # Hard-split a single over-long sentence on word boundaries
        while len(sentence) > max_chars:
            cut = sentence.rfind(" ", 0, max_chars)
            if cut <= 0:
                cut = max_chars
            head, sentence = sentence[:cut].strip(), sentence[cut:].strip()
            if current:
                chunks.append(current)
                current = ""
            if head:
                chunks.append(head)
        if not sentence:
            continue
        if current and len(current) + 1 + len(sentence) > max_chars:
            chunks.append(current)
            current = sentence
        else:
            current = (current + " " + sentence).strip() if current else sentence
    if current:
        chunks.append(current)
    return chunks


def generate_kokoro_audio(text, voice, lang, output_path, speed=1.0, pause=0.22):
    """Synthesize text with Kokoro in one process and write an MP3 file."""
    import numpy as np
    import soundfile as sf
    from kokoro_onnx import Kokoro

    models_dir = get_models_dir()
    ensure_model_files(models_dir)

    started = time.time()
    kokoro = Kokoro(
        os.path.join(models_dir, "kokoro-v1.0.onnx"),
        os.path.join(models_dir, "voices-v1.0.bin"),
    )

    available = set(kokoro.get_voices())
    if voice not in available:
        raise ValueError("Unknown Kokoro voice '{}'. Available: {}".format(voice, ", ".join(sorted(available))))

    if not lang or lang == "auto":
        lang = LANG_BY_PREFIX.get(voice[:2], "en-us")

    speed = max(0.5, min(2.0, float(speed or 1.0)))
    pause = max(0.0, min(1.5, float(pause if pause is not None else 0.22)))

    chunks = split_into_chunks(text)
    if not chunks:
        raise ValueError("No speakable text provided.")

    segments = []
    sample_rate = 24000
    for idx, chunk in enumerate(chunks):
        samples, sample_rate = kokoro.create(chunk, voice=voice, speed=speed, lang=lang)
        segments.append(np.asarray(samples, dtype=np.float32))
        if pause > 0 and idx < len(chunks) - 1:
            segments.append(np.zeros(int(sample_rate * pause), dtype=np.float32))

    audio = np.concatenate(segments) if len(segments) > 1 else segments[0]

    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
    _write_mp3(audio, sample_rate, output_path, sf)

    elapsed = time.time() - started
    duration = len(audio) / float(sample_rate)
    return {"time": "{:.2f}s".format(elapsed), "duration": duration, "chunks": len(chunks), "engine": "kokoro"}


def _write_mp3(audio, sample_rate, output_path, sf):
    """Write MP3 via ffmpeg (192k, matching tts_runner.py); fall back to libsndfile."""
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        wav_path = output_path + ".tmp.wav"
        try:
            sf.write(wav_path, audio, sample_rate)
            subprocess.run(
                [ffmpeg, "-y", "-v", "error", "-i", wav_path, "-b:a", "192k", output_path],
                check=True,
                timeout=300,
            )
            return
        except Exception:
            pass
        finally:
            try:
                if os.path.exists(wav_path):
                    os.unlink(wav_path)
            except OSError:
                pass
    # Fallback: libsndfile >= 1.1 can write MP3 directly
    sf.write(output_path, audio, sample_rate, format="MP3")


def main():
    if len(sys.argv) < 3:
        print('Usage: python kokoro_runner.py "<text or path_to_text>" "<voice_id>" [lang] [output_path] [options_json]')
        print('Example: python kokoro_runner.py "Hello world" "af_heart" en-us output.mp3')
        sys.exit(1)

    raw_arg = sys.argv[1].strip()
    voice = sys.argv[2].strip()
    language = sys.argv[3].strip() if len(sys.argv) > 3 else "auto"
    project_root = os.path.dirname(os.path.abspath(__file__))

    if len(sys.argv) > 4 and sys.argv[4].strip():
        output_file_path = os.path.abspath(sys.argv[4].strip())
    else:
        output_file_path = os.path.join(project_root, "output_kokoro.mp3")

    options = {}
    if len(sys.argv) > 5 and sys.argv[5].strip():
        opts_arg = sys.argv[5].strip()
        try:
            if os.path.isfile(opts_arg):
                with open(opts_arg, "r", encoding="utf-8") as f:
                    options = json.load(f)
            else:
                options = json.loads(opts_arg)
        except Exception as e:
            print("Warning: could not parse options JSON ({}); using defaults.".format(e))

    # First arg is either a text file path (server passes a temp script) or raw text
    if os.path.isfile(raw_arg):
        with open(raw_arg, "r", encoding="utf-8") as f:
            text = f.read().strip()
    else:
        text = raw_arg

    if not text:
        print("Voice generation failed: Text prompt is empty.")
        sys.exit(1)

    try:
        res = generate_kokoro_audio(
            text=text,
            voice=voice,
            lang=language,
            output_path=output_file_path,
            speed=options.get("speed", 1.0),
            pause=options.get("pause", 0.22),
        )
        print("SUCCESS: Voice generated successfully in {} [{}]: {}".format(res.get("time", "N/A"), res.get("engine", "kokoro"), output_file_path))
    except Exception as e:
        print("Voice generation failed: {}".format(e))
        sys.exit(1)


if __name__ == "__main__":
    main()
