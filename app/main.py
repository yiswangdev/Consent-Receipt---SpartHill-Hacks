import os
import time
import traceback
from threading import Lock
from uuid import uuid4
from pathlib import Path
from dotenv import load_dotenv
from fastapi import BackgroundTasks, FastAPI, File, HTTPException, UploadFile
from fastapi.responses import Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from .analyzer import ProviderError, active_providers, analyze_policy
from .documents import DocumentError, extract_policy_text
from .receipt import build_receipt
from .report import PolicyReport, build_report_pdf
from .translation import TranslationRequest, translate_receipt

load_dotenv()
ROOT = Path(__file__).resolve().parent.parent
MIN_CHARS = 200
JOB_TTL_SECONDS = 1800

app = FastAPI(title="ConsentReceipt")
_ANALYSIS_JOBS: dict[str, dict] = {}
_ANALYSIS_JOBS_LOCK = Lock()


class AnalyzeRequest(BaseModel):
    policy_text: str


@app.post("/api/extract")
async def extract(file: UploadFile = File(...)):
    payload = await file.read()
    try:
        text = extract_policy_text(file.filename or "", payload)
    except DocumentError as e:
        raise HTTPException(400, str(e))
    return {"policy_text": text, "file_name": file.filename or "Uploaded file"}


@app.get("/api/health")
def health():
    providers = active_providers()
    return {"ok": True, "ollama_configured": bool(providers), "providers": providers}


@app.get("/api/sample")
def sample():
    return {"policy_text": (ROOT / "samples" / "sample_policy.txt").read_text(encoding="utf-8").strip()}


def explain(e: Exception) -> tuple[int, str]:
    """Turn an error into a (status, message) people can act on."""
    if isinstance(e, RuntimeError):
        return 500, str(e)
    msg = str(e)
    if isinstance(e, ProviderError):
        hint = " Start Ollama or confirm OLLAMA_URL and OLLAMA_MODEL in .env." if "connection problem" in msg else ""
        return 502, f"Local AI request failed. {msg[:450]}{hint}"
    return 502, f"Something went wrong: {msg[:300]}"


def _update_analysis_progress(job_id: str, completed: int, total: int, message: str):
    with _ANALYSIS_JOBS_LOCK:
        job = _ANALYSIS_JOBS.get(job_id)
        if job is not None:
            job["progress"] = round(completed * 100 / total) if total else 100
            job["message"] = message


def _run_analysis_job(job_id: str, text: str):
    try:
        analysis, used_model = analyze_policy(
            text,
            progress_callback=lambda completed, total, message: _update_analysis_progress(
                job_id, completed, total, message
            ),
        )
        receipt = build_receipt(text, analysis, used_model)
        receipt["policy_text"] = text
        with _ANALYSIS_JOBS_LOCK:
            job = _ANALYSIS_JOBS.get(job_id)
            if job is not None:
                job.update(status="complete", progress=100, message="Receipt ready.", receipt=receipt)
    except Exception as e:
        traceback.print_exc()
        status, message = explain(e)
        with _ANALYSIS_JOBS_LOCK:
            job = _ANALYSIS_JOBS.get(job_id)
            if job is not None:
                job.update(status="error", error_status=status, error=message)


@app.post("/api/analyze", status_code=202)
def analyze(body: AnalyzeRequest, background_tasks: BackgroundTasks):
    text = body.policy_text.strip()
    if len(text) < MIN_CHARS:
        raise HTTPException(400, "That looks too short to be a privacy policy. Paste the full text.")
    now = time.monotonic()
    with _ANALYSIS_JOBS_LOCK:
        expired = [
            job_id for job_id, job in _ANALYSIS_JOBS.items()
            if now - job["created_at"] > JOB_TTL_SECONDS
        ]
        for job_id in expired:
            _ANALYSIS_JOBS.pop(job_id, None)
        job_id = uuid4().hex
        _ANALYSIS_JOBS[job_id] = {
            "status": "processing",
            "progress": 0,
            "message": "Preparing the first section.",
            "created_at": now,
        }
    background_tasks.add_task(_run_analysis_job, job_id, text)
    return {"job_id": job_id}


@app.get("/api/analyze/{job_id}")
def analysis_status(job_id: str):
    with _ANALYSIS_JOBS_LOCK:
        job = _ANALYSIS_JOBS.get(job_id)
        if job is None:
            raise HTTPException(404, "Analysis job was not found or has expired.")
        if job["status"] == "complete":
            completed = _ANALYSIS_JOBS.pop(job_id)
            return {
                "status": "complete",
                "progress": completed["progress"],
                "message": completed["message"],
                "receipt": completed["receipt"],
            }
        if job["status"] == "error":
            failed = _ANALYSIS_JOBS.pop(job_id)
            raise HTTPException(failed["error_status"], failed["error"])
        return {
            "status": job["status"],
            "progress": job["progress"],
            "message": job["message"],
        }


@app.post("/api/report")
def report(body: PolicyReport):
    pdf = build_report_pdf(body)
    return Response(pdf, media_type="application/pdf",
                    headers={"Content-Disposition": 'attachment; filename="consent-receipt.pdf"'})


@app.post("/api/translate")
def translate(body: TranslationRequest):
    try:
        return translate_receipt(body)
    except Exception as e:
        status, message = explain(e)
        raise HTTPException(status, message)


app.mount("/", StaticFiles(directory=ROOT / "static", html=True), name="static")
