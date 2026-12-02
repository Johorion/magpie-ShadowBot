export const CODES = Object.freeze({
  signInRequired: "sign_in_required",
  invalidRequest: "invalid_request",
  modelNotFound: "model_not_found",
  upstreamUnavailable: "upstream_unavailable",
  upstreamTimeout: "upstream_timeout",
  upstreamError: "upstream_error",
  notImplemented: "not_implemented",
})

const ERROR_TYPES = Object.freeze({
  sign_in_required: "authentication_error",
  invalid_request: "invalid_request_error",
  model_not_found: "model_not_found",
  upstream_unavailable: "upstream_error",
  upstream_timeout: "upstream_error",
  upstream_error: "upstream_error",
  not_implemented: "not_implemented",
})

export function jsonError(status, message, code, type, extraHeaders = {}) {
  const errorPayload = {
    error: {
      message: String(message || ""),
      type: type || ERROR_TYPES[code] || "upstream_error",
      code,
      status,
    },
  }
  return new Response(JSON.stringify(errorPayload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  })
}

export function signInRequired(message) {
  return jsonError(401, message, CODES.signInRequired)
}

export function notImplemented(message) {
  return jsonError(501, message, CODES.notImplemented)
}
