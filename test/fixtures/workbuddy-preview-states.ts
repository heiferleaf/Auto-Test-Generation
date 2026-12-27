// The panel changes while the active file and its toolbar stay in place.
export const reportWithQuote = '<p>月报记录：用户看到“文件出错或已被删除”后重新上传，本月收样 12 件。</p>';
export const emptyNotice = '<p>暂无内容</p>';
export const retryOnly = '<button>重新打开</button>';
export const stalePreview = '<div role="alert">预览失败，请稍后重试</div><canvas></canvas>';

export const previewStates = [
  ['简短正文', '<p>收样 12 件</p>', true],
  ['报告引用原错误', reportWithQuote, true],
  ['空白提示', emptyNotice, false],
  ['失败状态', '<div role="alert">预览失败</div>', false],
  ['失效提示', '<div>文件已失效</div>', false],
  ['生成中的提示', '<p>正在生成预览</p>', false],
  ['加载进度', '<div role="status">加载中，请稍候</div>', false],
  ['只剩预览操作', retryOnly, false],
  ['只剩工具栏', '<div role="toolbar"><div role="button">切换视图</div></div>', false],
  ['文档正文记录故障', '<p>月报正文，已修复预览加载失败的问题，收样 12 件。</p>', true],
  ['已隐藏的加载提示', '<p hidden>加载中…</p><canvas></canvas>', true],
  ['渲染失败后保留上一帧', stalePreview, false],
  ['告警消失后画面仍可见', stalePreview.replace('<div', '<div hidden'), true],
  ['可见进度条覆盖上一帧', '<canvas></canvas><div role="progressbar" aria-valuenow="40"></div>', false],
  ['进度条已隐藏', '<canvas></canvas><div hidden role="progressbar" aria-valuenow="40"></div>', true],
  ['失败提示不是正文', '<p>预览加载失败</p>', false],
  ['失败后残留的画布', '<p>预览加载失败，请重试</p><canvas></canvas>', false],
  ...['预览失败，请稍后重试', '文件已被删除，请稍后重试'].flatMap(message => [
    [message, `<p>${message}</p>`, false],
    [message + '（保留画布）', `<p>${message}</p><canvas></canvas>`, false],
    [message + '（状态栏）', `<div role="status">${message}</div>`, false],
    [message + '（状态栏和画布）', `<div role="status">${message}</div><canvas></canvas>`, false],
  ] as const),
  ['剩余画布仍在局部加载', '<canvas></canvas><div aria-busy="true">加载中…</div>', false],
  ['只有加载提示', '<div>预览加载中…</div>', false],
  ['尚未完成的预览', '<div aria-busy="true">正在生成预览</div>', false],
] as const;
