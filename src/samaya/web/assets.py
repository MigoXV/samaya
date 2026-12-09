"""Precompressed representations of versioned Vite assets."""

import re

from starlette.datastructures import Headers
from starlette.exceptions import HTTPException
from starlette.staticfiles import StaticFiles
from starlette.types import Scope

VERSIONED = re.compile(r"[^/]+-[\w-]{8}\.(js|css)")


def encoding_weights(value: str) -> dict[str, float]:
    weights = {}
    for encoding in value.split(","):
        name, *parameters = encoding.split(";")
        quality = "1"
        for parameter in parameters:
            key, _, value = parameter.partition("=")
            if key.strip().lower() == "q":
                quality = value.strip()
                break
        try:
            weights[name.strip().lower()] = float(quality)
        except ValueError:
            continue
    return {
        coding: weight
        for coding in ("br", "gzip")
        if 0 < (weight := weights.get(coding, weights.get("*", 0))) <= 1
    }


def accepts_gzip(value: str) -> bool:
    return "gzip" in encoding_weights(value)


class BuildAssets(StaticFiles):
    async def get_response(self, path: str, scope: Scope):
        match = VERSIONED.fullmatch(path)
        if not match:
            if path.endswith((".gz", ".br")):
                raise HTTPException(404)
            return await super().get_response(path, scope)

        response = None
        weights = encoding_weights(Headers(scope=scope).get("accept-encoding", ""))
        for coding in sorted(weights, key=weights.__getitem__, reverse=True):
            try:
                response = await super().get_response(
                    path + (".br" if coding == "br" else ".gz"), scope
                )
            except HTTPException as exc:
                if exc.status_code != 404:
                    raise
                continue
            if response.status_code != 304:
                response.headers["Content-Encoding"] = coding
                response.headers["Content-Type"] = (
                    "text/css" if match[1] == "css" else "text/javascript"
                )
            break
        if response is None:
            response = await super().get_response(path, scope)
        response.headers.add_vary_header("Accept-Encoding")
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        return response
