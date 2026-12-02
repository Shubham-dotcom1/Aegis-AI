# Deployment Guide (Local Docker, Python Venv & Azure Container Apps)

## 1. Local Development (Without Docker)
1. Start the FastAPI PaddleOCR microservice:
   ```powershell
   cd "d:\My Creation\Aegis AI\ocr-service"
   .\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000
   ```
2. Run SQL migration [003_document_intelligence.sql](file:///d:/My%20Creation/Aegis%20AI/supabase/migrations/003_document_intelligence.sql) in the **Supabase SQL Editor**.
3. Copy [.env.example](file:///d:/My%20Creation/Aegis%20AI/.env.example) values (`OCR_SERVICE_URL`, `OCR_API_KEY`, `GEMINI_MODEL_FAST`, `GEMINI_MODEL_EXTRACT`, limits) into `.env` and start backend:
   ```powershell
   cd "d:\My Creation\Aegis AI"
   npm run build
   npm run dev
   ```

## 2. Local Docker Compose Deployment
```bash
cd infrastructure
docker compose up --build
```
To include optional local Valkey cache/queue:
```bash
docker compose --profile valkey up --build
```

## 3. Azure Container Apps Deployment (Explicit Approval Required Before Provisioning)
> **Important**: Never provision cloud resources automatically without verifying your Azure for Students credit balance and checking current regional pricing. **Budget alerts notify only — they do NOT automatically cap spending.**

Recommended low-cost Azure Container Apps Consumption profile (after local benchmarking):
- **Plan**: Azure Container Apps Consumption (`scale-to-zero`, `minReplicas: 0`, `maxReplicas: 1`).
- **OCR Container Sizing**: `1.0 vCPU`, `2.0 GiB RAM` (`MAX_CONCURRENT_OCR_JOBS=1`), deployed to **`japaneast` (Tokyo)** to co-locate in the same city as your Supabase `ap-northeast-1` (Tokyo) project (fallback: `eastasia` or `southeastasia` if restricted by Student subscription region policy).
- **Hidden Cost Checklist to Verify Before Deploying**:
  1. Azure Container Registry (ACR Basic ~USD 5/mo) vs **GitHub Container Registry (`ghcr.io`, \$0)** — prefer `ghcr.io` via GitHub Actions so no ACR is needed and no local Docker installation is required.
  2. Log Analytics ingestion retention (first 5 GB/month free; configure conservative retention).
  3. Outbound egress from Azure to Supabase Storage & Gemini API.
  4. Idle container CPU/memory if `minReplicas > 0` (keep `minReplicas: 0` so idle cost = \$0; cold starts take ~15–25s).

Example \$0 Azure CLI commands using a `ghcr.io` image (for manual execution only when authorized):
```bash
az group create --name aegis-ocr-rg --location japaneast

az containerapp env create \
  --name aegis-ocr-env \
  --resource-group aegis-ocr-rg \
  --location japaneast

az containerapp create \
  --name aegis-ocr-service \
  --resource-group aegis-ocr-rg \
  --environment aegis-ocr-env \
  --image ghcr.io/shubham-dotcom1/aegis-ocr-service:latest \
  --target-port 8000 \
  --ingress external \
  --min-replicas 0 \
  --max-replicas 1 \
  --cpu 1.0 \
  --memory 2.0Gi \
  --secrets ocr-api-key="<strong-random-key>" \
  --env-vars OCR_API_KEY=secretref:ocr-api-key CPU_THREADS=1 MAX_CONCURRENT_OCR_JOBS=1
```

## 4. Upstash Redis Cache Deployment (\$0 Free Tier, Tokyo `ap-northeast-1`)
Using **Upstash Redis** in **Tokyo (`ap-northeast-1`)** co-locates your cache directly alongside Supabase (`ap-northeast`) and Azure Container Apps (`japaneast`) with zero idle compute bills:

- **Upstash Free Tier Limits**: `250 MB` storage, **500,000 commands/month**, `10 GB` bandwidth, 1 free DB (\$0/month, no credit card).
- **Important Free-Tier Rule**: Keep `QUEUE_PROVIDER=postgres` (`processing_jobs`) so BullMQ polling does not burn the 500k monthly command cap. Use Upstash exclusively for fast extraction caching (`ocr:file:...`), in-flight locks (`ocr:lock:...`), and Gemini rate limiting (`gemini:daily:...`).

### Setup Steps
1. Open [console.upstash.com](https://console.upstash.com) -> **Create Database**.
2. Region: **AWS `ap-northeast-1` (Tokyo)**, Type: **Regional**, Eviction: optional LRU.
3. Copy the TLS Redis URL (`rediss://default:<password>@<endpoint>.upstash.io:6379`).
4. Add to your backend `.env`:
   - `REDIS_ENABLED=true`
   - `REDIS_URL=rediss://default:<password>@<endpoint>.upstash.io:6379`
   - `QUEUE_PROVIDER=postgres`
5. Restart your Node backend and verify `GET /health` returns `"redis_enabled": true`.
