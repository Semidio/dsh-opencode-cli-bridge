/**
 * 白名单边界：桥接在交给 DSH root `run_code` 的程序前前置包装，收窄 PTC 的 `tools` 命名空间。
 * 依据 Spike 06（真实桌面 0.4.0-rc.2 验证）：`tools.restrict` 只过滤继承工具，agent own-scope 的
 * `cua` 等会泄漏；程序内读取 `globalThis.tools` 重建一个只含白名单函数的命名空间即可强制边界，
 * 且 DSH 每次求值会重新注入完整命名空间后再被本包装收窄（可跨 step 重复应用）。
 */
export type ToolWhitelist = { kind: 'all'; deny?: readonly string[] } | { kind: 'only'; allow: readonly string[] };

/** 当前求值中 DSH 实际暴露的绑定名（运行时由包装读取），生成包装代码文本。 */
export function wrapProgram(code: string, whitelist: ToolWhitelist): string {
  const spec = JSON.stringify(whitelist.kind === 'only' ? { kind: 'only', allow: whitelist.allow } : { kind: 'all', deny: whitelist.deny ?? [] });
  const preamble = [
    ';(() => {',
    '  const __spec = ' + spec + ';',
    '  const __all = globalThis.tools;',
    '  const __kept = Object.create(null);',
    '  if (__all && typeof __all === "object") {',
    '    const __names = __spec.kind === "only" ? __spec.allow : Object.keys(__all);',
    '    const __deny = __spec.deny || [];',
    '    for (const __k of __names) {',
    '      if (__deny.includes(__k)) continue;',
    '      if (typeof __all[__k] === "function") __kept[__k] = __all[__k];',
    '    }',
    '  }',
    '  Object.defineProperty(globalThis, "tools", { configurable: true, enumerable: true, writable: true, value: Object.freeze(__kept) });',
    '})();',
    '',
  ].join('\n');
  return preamble + code;
}

/** 若白名单为 all 且无 deny 项，则无需包装（保持程序原文，不改变栈行号）。 */
export function needsWrapper(whitelist: ToolWhitelist): boolean {
  return whitelist.kind === 'only' || (whitelist.deny?.length ?? 0) > 0;
}
