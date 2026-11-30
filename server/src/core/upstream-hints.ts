/**
 * 上游鉴权错误 → 人话解释
 *
 * 背景：千帆同一把 Key 在不同产品线之间不通用，填错卡片时上游返回的是
 * 「401 + 一个错误码」，光看状态码只能猜。这些错误码是实测确认过的，
 * 直接映射成「该怎么做」，比「检查是不是拿错了 Key」有用得多。
 *
 * 只收实测确认过的码，不臆测厂商没公开的码。
 */

export interface KnownHint {
  /** 人话解释，直接展示给用户 */
  hint: string;
  /**
   * 该把 Key 改填到哪个内置方案（preset key）。
   * 有值时界面给一个一键迁移按钮，而不是让用户自己去「新增提供商」里找。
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
];

/** 在响应体里找已知错误码，返回可执行的解释；没有命中返回 null */
export function explainUpstreamAuthError(bodyText: string): KnownHint | null {
  if (!bodyText) return null;
  for (const k of KNOWN) {
    if (bodyText.includes(k.code)) return { hint: k.hint, suggestPreset: k.suggestPreset };
  }
  return null;
}

/** 从响应体里尽量取出错误码，用于日志与排障展示 */
export function upstreamErrorCode(bodyText: string): string | null {
  for (const k of KNOWN) {
    if (bodyText.includes(k.code)) return k.code;
  }
  return null;
}
