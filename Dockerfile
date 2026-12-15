# Production Dockerfile for SK - VoiceClone Studio on Railway
FROM node:20-bookworm-slim

# Prevent interactive prompts during apt installs
ENV DEBIAN_FRONTEND=noninteractive

# Install Python 3, pip, venv, ffmpeg, libsndfile1, build tools and certificates
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    python3-venv \
    ffmpeg \
    libsndfile1 \
    ca-certificates \
    curl \
    build-essential \
    && rm -rf /var/lib/apt/lists/*

# Set up isolated Python virtual environment
RUN python3 -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"
ENV PYTHON_PATH="/opt/venv/bin/python"

# App workspace
WORKDIR /app

# Install Python dependencies first for layer caching
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# Download Kokoro-82M model files into the image (325MB + 28MB, Apache-2.0).
# Done before COPY so the layer stays cached; kokoro_runner.py also has a
# runtime-download fallback if these are ever missing.
RUN mkdir -p /app/models/kokoro \
    && curl -fsSL --retry 3 -o /app/models/kokoro/kokoro-v1.0.onnx \
       https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx \
    && curl -fsSL --retry 3 -o /app/models/kokoro/voices-v1.0.bin \
       https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin \
    && ls -la /app/models/kokoro/

# Copy all application files before npm install so postinstall build succeeds
COPY . .

# Install Node dependencies and generate Prisma Client
RUN npm install
RUN npx prisma generate

# Build frontend production bundle
RUN npm run build

# Application environment configuration
ENV NODE_ENV=production
ENV PORT=5000

# Expose port (Railway dynamically injects PORT)
EXPOSE 5000

# Start Express server
CMD ["node", "server.js"]
