import re
from typing import List, Tuple
from .schemas import ClassificationHint, DocumentGroup, PageBoundaryRole

DOCUMENT_KEYWORD_RULES = {
    "Invoice": [
        (re.compile(r"\btax\s+invoice\b", re.I), 0.45, "tax_invoice_header"),
        (re.compile(r"\binvoice\s*(?:no|number|#|date)\b", re.I), 0.30, "invoice_number_or_date"),
        (re.compile(r"\bgstin\b|\bcgst\b|\bsgst\b|\bigst\b", re.I), 0.25, "gst_tax_terms"),
        (re.compile(r"\bbill\s+to\b|\bship\s+to\b|\bhsn\b|\bsac\b", re.I), 0.15, "billing_or_hsn"),
    ],
    "Receipt": [
        (re.compile(r"\bpayment\s+receipt\b|\bofficial\s+receipt\b|\breceipt\s*(?:no|#)\b", re.I), 0.50, "receipt_header"),
        (re.compile(r"\bamount\s+received\b|\bpaid\s+in\s+full\b|\btendered\b|\bchange\s+due\b", re.I), 0.30, "payment_received"),
    ],
    "Purchase Order": [
        (re.compile(r"\bpurchase\s+order\b|\bp\.?o\.?\s*(?:no|number|#)\b", re.I), 0.60, "purchase_order_header"),
        (re.compile(r"\bdelivery\s+schedule\b|\brequisition\b|\bvendor\s+code\b", re.I), 0.20, "po_terms"),
    ],
    "Quotation": [
        (re.compile(r"\bquotation\b|\bprice\s+quote\b|\bestimate\s*(?:no|#)\b|\bproforma\s+invoice\b", re.I), 0.60, "quotation_header"),
        (re.compile(r"\bvalid\s+until\b|\bvalidity\b|\bquote\s+date\b", re.I), 0.20, "quote_validity"),
    ],
    "Delivery Challan": [
        (re.compile(r"\bdelivery\s+challan\b|\bchallan\s*(?:no|number|#)\b", re.I), 0.65, "delivery_challan_header"),
        (re.compile(r"\bvehicle\s+no\b|\btransporter\b|\blr\s*no\b|\bdispatch\b", re.I), 0.20, "transport_terms"),
    ],
    "Contract": [
        (re.compile(r"\bmaster\s+services\s+agreement\b|\bservice\s+agreement\b|\bterms\s+and\s+conditions\b", re.I), 0.45, "agreement_header"),
        (re.compile(r"\bwhereas\b|\bindemnif|\bgoverning\s+law\b|\bwitnesseth\b", re.I), 0.35, "legal_clauses"),
    ],
}

INVOICE_NO_PATTERN = re.compile(r"\b(?:inv(?:oice)?\s*(?:no|number|#)[:.\-\s]*([A-Z0-9\-\/]{3,28}))\b", re.I)
PAGE_X_OF_Y_PATTERN = re.compile(r"\bpage\s+(\d+)\s+of\s+(\d+)\b", re.I)
END_TOTAL_PATTERN = re.compile(r"\b(?:grand\s+total|total\s+invoice\s+value|net\s+payable|amount\s+in\s+words)\b", re.I)


def classify_text(text: str) -> ClassificationHint:
    cleaned = (text or "").strip()
    if len(cleaned) < 12:
        return ClassificationHint(document_type="Unknown", confidence=0.1, matched_rules=["empty_or_short_text"])

    scores = {}
    matched = {}
    for doc_type, rules in DOCUMENT_KEYWORD_RULES.items():
        score = 0.0
        hits = []
        for regex, weight, label in rules:
            if regex.search(cleaned):
                score += weight
                hits.append(label)
        scores[doc_type] = min(0.99, score)
        matched[doc_type] = hits

    best_type = max(scores, key=lambda k: scores[k])
    best_score = scores[best_type]
    if best_score < 0.25:
        if re.search(r"\b(date|amount|total|bank|account|statement)\b", cleaned, re.I):
            return ClassificationHint(document_type="Other", confidence=0.45, matched_rules=["generic_business_terms"])
        return ClassificationHint(document_type="Unknown", confidence=0.25, matched_rules=[])

    return ClassificationHint(
        document_type=best_type,
        confidence=round(best_score, 3),
        matched_rules=matched[best_type],
    )


def detect_page_boundary_role(text: str, page_kind: str) -> PageBoundaryRole:
    if page_kind == "blank" or not (text or "").strip():
        return "blank"

    cls = classify_text(text)
    page_marker = PAGE_X_OF_Y_PATTERN.search(text)
    has_header = bool(
        re.search(r"\b(tax\s+invoice|invoice\s*(?:no|number|#)|purchase\s+order|delivery\s+challan|quotation|payment\s+receipt)\b", text, re.I)
    )
    has_total = bool(END_TOTAL_PATTERN.search(text))

    if page_marker:
        cur_p = int(page_marker.group(1))
        tot_p = int(page_marker.group(2))
        if cur_p == 1 and tot_p > 1:
            return "start"
        if cur_p == tot_p and tot_p > 1:
            return "end"
        if 1 < cur_p < tot_p:
            return "continuation"

    if cls.document_type in ("Contract",) and not has_total:
        return "attachment"
    if has_header and has_total:
        return "standalone"
    if has_header and not has_total:
        return "start"
    if not has_header and has_total:
        return "end"
    return "continuation" if re.search(r"\b(sl\.?\s*no|hsn|sac|qty|rate|amount|continued)\b", text, re.I) else "standalone"


def group_pages_into_documents(pages_meta: List[Tuple[int, str, PageBoundaryRole, ClassificationHint]]) -> List[DocumentGroup]:
    """
    Groups ordered pages `(page_number, full_text, boundary_role, classification)` into logical documents
    so multi-page invoices stay united while separate invoices in one PDF stay split.
    """
    if not pages_meta:
        return []

    groups: List[DocumentGroup] = []
    cur_pages: List[int] = []
    cur_type = "Unknown"
    cur_conf = 0.0
    cur_inv_no: str | None = None

    def flush_group() -> None:
        nonlocal cur_pages, cur_type, cur_conf, cur_inv_no
        if not cur_pages:
            return
        groups.append(
            DocumentGroup(
                group_index=len(groups) + 1,
                start_page=cur_pages[0],
                end_page=cur_pages[-1],
                document_type=cur_type,
                confidence=round(cur_conf, 3),
                page_numbers=list(cur_pages),
            )
        )
        cur_pages = []
        cur_type = "Unknown"
        cur_conf = 0.0
        cur_inv_no = None

    for page_num, text, role, cls in pages_meta:
        if role == "blank":
            continue

        inv_match = INVOICE_NO_PATTERN.search(text or "")
        page_inv_no = inv_match.group(1).upper() if inv_match else None

        should_split = False
        if not cur_pages:
            should_split = True
        elif role in ("start", "standalone"):
            # If invoice number differs explicitly OR a new start header appears after previous group ended
            if page_inv_no and cur_inv_no and page_inv_no != cur_inv_no:
                should_split = True
            elif cls.document_type != "Unknown" and cur_type != "Unknown" and cls.document_type != cur_type:
                should_split = True
            elif role == "start" and not (page_inv_no and page_inv_no == cur_inv_no):
                should_split = True

        if should_split and cur_pages:
            flush_group()

        cur_pages.append(page_num)
        if cls.confidence >= cur_conf and cls.document_type != "Unknown":
            cur_type = cls.document_type
            cur_conf = cls.confidence
        if page_inv_no and not cur_inv_no:
            cur_inv_no = page_inv_no

        if role in ("end", "standalone") and role != "continuation":
            # Keep open only if next page is continuation; standalone can safely stay candidate to flush on next non-continuation
            pass

    flush_group()
    return groups
