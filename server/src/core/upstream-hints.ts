/**
 * Upstream auth errors → plain-language explanations
 *
 * Background: Qianfan keys are not interchangeable across product lines. When a key is entered in the wrong card, the upstream returns
 * "401 + an error code"; the status code alone only allows guesswork. These error codes have been confirmed through testing,
 * so mapping them directly to "what to do" is far more useful than "check whether you used the wrong key".
 *
 * Only codes confirmed through testing are included; do not guess codes the vendor has not published.
 */

export interface KnownHint {
  /** Plain-language explanation, shown directly to the user */
  hint: string;
  /**
   * Which built-in plan to move the key to (preset key).
   * When set, the UI shows a one-click migration button instead of making the user search in "Add provider".
   */
  suggestPreset?: string;
}

interface KnownCode extends KnownHint {
  code: string;
}

const KNOWN: KnownCode[] = [
  {
    code: 'token_plan_person_api_key_not_allowed',
    hint: '这把 Key 是「Token Plan 个人版」专属 Key，只能用于 /v2/tokenplan/personal 与 /anthropic/tokenplan/personal。按量付费的「百度千帆」用不了它，要改填到「百度千帆 Token Plan」方案。',
    suggestPreset: 'qianfan-plan',
  },
  {
    code: 'coding_plan_api_key_not_allowed',
    hint: '这把 Key 是 Coding Plan 专属 Key，只能用于 /v2/coding 与 /anthropic/coding。应改填到「百度千帆 Coding Plan」方案。',
    suggestPreset: 'qianfan-coding',
  },
  {
    code: 'token_plan_person_model_not_supported',
    hint: 'Key 是对的，但这个模型不在 Token Plan 个人版放行名单里。用 qianfan-code-latest（跟随控制台选中的模型），或换成本方案里列出的模型。',
  },
  {
    code: 'invalid_iam_token',
    hint: 'Key 本身不被接受：可能复制不完整（前后有空格/换行）、已删除，或者不属于当前账号。',
  },
  {
    code: 'AccessDenied',
    hint: '鉴权头写法不对：千帆的 OpenAI 兼容端点只认 Authorization: Bearer，发 x-api-key 会得到 AccessDenied。',
  },
  {
    code: '401002',
    hint: '腾讯云 TokenHub 的 API Key 无效，或 Key 与 Base URL 不在同一站点：广州和新加坡的 Key 不互通。用套餐 Key（sk-tp- 开头）的话要改填到「腾讯云 TokenHub Token Plan」。',
  },
  {
    code: '20033',
    hint: '模型名不在当前腾讯云 Token Plan 放行名单里。换用方案里列出的模型，并确认 Model ID 全部小写。',
  },
];

/** Find a known error code in the response body and return an actionable explanation; return null if none matches */
export function explainUpstreamAuthError(bodyText: string): KnownHint | null {
  if (!bodyText) return null;
  for (const k of KNOWN) {
    if (bodyText.includes(k.code)) return { hint: k.hint, suggestPreset: k.suggestPreset };
  }
  return null;
}

/** Extract an error code from the response body where possible, for logs and troubleshooting display */
export function upstreamErrorCode(bodyText: string): string | null {
  for (const k of KNOWN) {
    if (bodyText.includes(k.code)) return k.code;
  }
  return null;
}
