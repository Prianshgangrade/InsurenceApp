"""Citation verifier (04 §6.6): only chunks that were actually given to the generator can be cited."""


def verify_citations(cited_ids: list[str], allowed_ids: set[str]) -> list[str]:
    """Keep cited ids that are among the top-5 chunks, de-duplicated, in the order cited."""
    seen: set[str] = set()
    out: list[str] = []
    for cid in cited_ids:
        if cid in allowed_ids and cid not in seen:
            seen.add(cid)
            out.append(cid)
    return out
