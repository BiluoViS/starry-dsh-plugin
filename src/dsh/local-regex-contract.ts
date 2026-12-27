// DSH preset rules are consumed by Rust fixed_replacement, not App asset RegexService.
export function validPresetRuleContract(rule: { pattern: string; flags: string; replacement: string }): boolean {
  return rule.pattern.length > 0 && /^[gimsu]*$/.test(rule.flags) &&
    new Set(rule.flags).size === rule.flags.length &&
    !["$<", "$'", "$`"].some(token => rule.replacement.includes(token));
}
