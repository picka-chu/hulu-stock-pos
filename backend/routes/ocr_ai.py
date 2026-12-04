"""
OCR-First AI Product Identification  v1.0
════════════════════════════════════════════════════════════════════════════════

NEW FLOW:
  POST /api/ai/identify-from-text
    Receives: extracted OCR text (name/brand/barcode/expiry hints), optional barcode
    1. Sends ONLY the extracted text to Gemini 2.5 Flash (NOT the image)
    2. Gemini infers product_name, brand, description, barcode, expiry_date, category
    3. Returns structured product data — client fills price/qty and confirms

WHY: Sending full product images to Gemini is slow, bandwidth-heavy and expensive.
     Client-side OCR (Tesseract.js) + barcode detection extracts text locally,
     then we send a tiny JSON text payload to Gemini. Works on Android, iPhone,
     and PC — same code path everywhere.

Mounted at /api/ai  (see backend/main.py)
"""

import os, re, json, logging, asyncio
from typing import Optional, List

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from middleware.auth import get_current_user
from database import get_supabase_client
from .gemini_pool import get_active_key as _get_active_key, rotate_after_429, key_count as _key_count

logger         = logging.getLogger("ocr_ai")
router         = APIRouter()
GEMINI_TIMEOUT = 45

GEMINI_MODEL = os.getenv("GEMINI_MODEL", "gemini-2.5-flash")
GEMINI_BASE  = "https://generativelanguage.googleapis.com/v1beta/models"


# ── Pydantic models ─────────────────────────────────────────────────────────────

class CategoryRef(BaseModel):
    id:   str
    name: str


class IdentifyFromTextRequest(BaseModel):
    ocr_text:       str          # raw text extracted from product label (OCR)
    barcode:        Optional[str] = None   # if a barcode was detected separately
    categories:     List[CategoryRef] = []
    branch_id:      Optional[str] = None


class IdentifyFromTextResponse(BaseModel):
    product_name:    str
    brand:           str
    description:     str
    barcode:         str
    expiry_date:     Optional[str] = None
    category_id:     Optional[str] = None
    category_name:   Optional[str] = None
    category_is_new: bool = False
    confidence:      float = 0.8
    source:          str = "gemini_text"


# ── Gemini helpers ──────────────────────────────────────────────────────────────

def _build_text_prompt(ocr_text: str, barcode: Optional[str], categories: List[CategoryRef]) -> str:
    cat_list = "\n".join(f"  - id:{c.id}  name:{c.name}" for c in categories) \
               if categories else "  (none yet — suggest a new one)"
    barcode_line = f"Barcode detected: **{barcode}**" if barcode else "No barcode detected."
    # Cap OCR text — labels are short; this protects latency, tokens and cost.
    clean_text = (ocr_text or "").strip()[:4000]
    ocr_line = f"OCR text from product label:\n---\n{clean_text}\n---" if clean_text else "No OCR text available."

    return f"""You are a retail product data expert.

{ocr_line}

{barcode_line}

TASK:
From the OCR text above (and optional barcode), identify the product and return:
- product_name: full official product name
- brand: brand / manufacturer name (empty string if unknown)
- description: one sentence max 120 chars (empty string if unknown)
- barcode: the barcode/EAN/UPC if found in text or provided, else ""
- expiry_date: YYYY-MM-DD if an expiry/best-before date is visible in the OCR text, else null. If only month/year shown, use last day of that month.
- category_id: id from the existing categories list if a match exists, else null
- category_name: matched existing category name OR a new specific subcategory (max 30 chars)
- category_is_new: true if you suggested a new category name
- confidence: 0.0 to 1.0 — how confident you are in the identification

EXISTING CATEGORIES (match one if suitable, otherwise suggest a new one):
{cat_list}

Return ONLY a valid JSON object — no markdown, no code fences, no extra text."""


async def _call_gemini_text(ocr_text: str, barcode: Optional[str], categories: List[CategoryRef], retries: int = 4) -> dict:
    """Call Gemini 2.5 Flash with extracted TEXT only (no image)."""
    last_err = None
    prompt = _build_text_prompt(ocr_text, barcode, categories)

    for attempt in range(max(retries, _key_count())):
        key_obj = await _get_active_key()
        if not key_obj:
            raise HTTPException(503, "No Gemini API key configured.")

        url = f"{GEMINI_BASE}/{GEMINI_MODEL}:generateContent?key={key_obj.key}"
        payload = {
            "contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": {
                "maxOutputTokens": 2048,
                "temperature": 0.1,
            },
            "safetySettings": [
                {"category": c, "threshold": "BLOCK_NONE"}
                for c in ("HARM_CATEGORY_DANGEROUS_CONTENT",
                          "HARM_CATEGORY_HATE_SPEECH",
                          "HARM_CATEGORY_HARASSMENT",
                          "HARM_CATEGORY_SEXUALLY_EXPLICIT")
            ],
        }

        try:
            async with httpx.AsyncClient(timeout=GEMINI_TIMEOUT) as client:
                resp = await client.post(url, json=payload)

            if resp.status_code == 429:
                await rotate_after_429(key_obj)
                last_err = f"Gemini rate limit (key #{key_obj.idx})"
                await asyncio.sleep(2 ** attempt)
                continue

            if resp.status_code != 200:
                last_err = f"Gemini HTTP {resp.status_code}"
                await asyncio.sleep(1 + attempt)
                continue

            data = resp.json()
            text = ""
            try:
                text = data["candidates"][0]["content"]["parts"][0]["text"]
            except (KeyError, IndexError, TypeError):
                text = json.dumps(data)

            # Strip markdown fences if Gemini adds them
            text = text.strip()
            if text.startswith("```"):
                text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.IGNORECASE)
                text = re.sub(r"\s*```$", "", text)

            result = json.loads(text)
            if not isinstance(result, dict):
                raise json.JSONDecodeError("Gemini did not return a JSON object", text, 0)

            # Coerce to the response schema — Gemini sometimes returns numbers
            # or nulls where strings are expected.
            for _k in ("product_name", "brand", "description", "barcode", "category_name"):
                _v = result.get(_k)
                result[_k] = "" if _v is None else str(_v).strip()

            # A locally detected barcode is ground truth — never let the model
            # replace it with a hallucinated value.
            if barcode:
                result["barcode"] = barcode
            elif not result["barcode"]:
                result["barcode"] = ""

            for _k in ("expiry_date", "category_id"):
                if result.get(_k) in ("", "null", "None", "N/A", "n/a", 0):
                    result[_k] = None

            try:
                result["confidence"] = float(result.get("confidence") or 0)
            except (TypeError, ValueError):
                result["confidence"] = 0.8

            result["category_is_new"] = bool(result.get("category_is_new"))
            result["source"] = "gemini_text"
            return result

        except httpx.TimeoutException:
            last_err = "Gemini request timed out"
            await asyncio.sleep(1 + attempt)
            continue
        except json.JSONDecodeError as e:
            last_err = f"Gemini returned invalid JSON: {str(e)[:120]}"
            await asyncio.sleep(1 + attempt)
            continue
        except HTTPException:
            raise
        except Exception as e:
            last_err = str(e)
            await asyncio.sleep(1 + attempt)
            continue

    raise HTTPException(502, f"Gemini identification failed: {last_err}")


# ── Routes ──────────────────────────────────────────────────────────────────────

@router.post("/identify-from-text", response_model=IdentifyFromTextResponse)
async def identify_from_text(
    body: IdentifyFromTextRequest,
    current_user: dict = Depends(get_current_user),
):
    """
    Identify a product from OCR-extracted text (no image sent to Gemini).

    Client extracts text locally via Tesseract.js + barcode detection, then
    sends only the text here. Gemini returns structured product data.
    """
    org_id = current_user["organization_id"]

    if not (body.ocr_text or "").strip() and not (body.barcode or "").strip():
        raise HTTPException(400, "Provide OCR text or a barcode to identify.")

    # Cost control: share the per-org daily AI quota enforced by /vision/scan.
    # (Premium gating is intentionally not applied here — the OCR flow is a
    # core POS feature — but a runaway loop must not be able to burn Gemini
    # quota indefinitely.)
    _ai_increment = None
    try:
        from .vision import _get_org as _ai_org, _increment_usage as _ai_increment
        _usage = await _ai_org(org_id)
        _limit = int(_usage.get("limit") or 0)
        if _limit and int(_usage.get("used") or 0) >= _limit:
            raise HTTPException(
                429,
                f"Daily AI scan limit reached ({_usage.get('used')}/{_limit}). Try again tomorrow.",
            )
    except HTTPException:
        raise
    except Exception as _e:
        logger.warning(f"[OCR-AI] usage check failed (continuing): {_e}")

    # Fetch org categories for category matching (branch + shared, like vision.py)
    client = await get_supabase_client()
    categories: List[CategoryRef] = []
    if client:
        try:
            if body.branch_id:
                r_branch, r_shared = await asyncio.gather(
                    asyncio.to_thread(lambda: client.table("categories").select("id, name")
                        .eq("organization_id", org_id)
                        .eq("branch_id", str(body.branch_id))
                        .limit(200).execute()),
                    asyncio.to_thread(lambda: client.table("categories").select("id, name")
                        .eq("organization_id", org_id)
                        .is_("branch_id", "null")
                        .limit(200).execute()),
                )
                rows = (r_branch.data or []) + (r_shared.data or [])
            else:
                cat_resp = await asyncio.to_thread(
                    lambda: client.table("categories").select("id, name")
                        .eq("organization_id", org_id)
                        .limit(200).execute()
                )
                rows = cat_resp.data or []

            seen = set()
            for c in rows:
                cid = str(c.get("id"))
                if not cid or cid in seen:
                    continue
                seen.add(cid)
                categories.append(CategoryRef(id=cid, name=c.get("name") or ""))

            categories.sort(key=lambda c: c.name.lower())
        except Exception as e:
            logger.warning(f"[OCR-AI] category fetch failed: {e}")

    result = await _call_gemini_text(
        ocr_text=body.ocr_text,
        barcode=body.barcode,
        categories=categories,
    )

    if _ai_increment:
        try:
            await _ai_increment(org_id)
        except Exception as _e:
            logger.warning(f"[OCR-AI] usage increment failed: {_e}")

    logger.info(
        f"[OCR-AI] org={org_id} name='{result.get('product_name','')}' "
        f"barcode='{result.get('barcode','')}' conf={result.get('confidence','?')}"
    )
    return result
