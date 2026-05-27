figma.showUI(__html__, { width: 420, height: 520 });

const FONT_LOAD_TIMEOUT_MS = 8000;

const getSelectedTextNodes = () => {
  return figma.currentPage.selection.filter((node) => node.type === 'TEXT');
};

const getSelectionInfo = () => {
  const selection = figma.currentPage.selection;
  const textNodes = getSelectedTextNodes();

  return {
    totalSelected: selection.length,
    textNodeCount: textNodes.length,
    unsupportedCount: selection.length - textNodes.length,
    items: textNodes.map((node) => ({
      nodeId: node.id,
      name: node.name,
      text: node.characters
    }))
  };
};

const postSelectionInfo = () => {
  figma.ui.postMessage({
    type: 'selection-info',
    selection: getSelectionInfo()
  });
};

const postApplyProgress = (current, total, nodeId, name) => {
  figma.ui.postMessage({
    type: 'apply-progress',
    current,
    total,
    nodeId,
    name
  });
};

const withTimeout = (promise, ms, message) => {
  let timer;

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(message));
    }, ms);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timer);
  });
};

const getFontList = (node) => {
  if (node.fontName !== figma.mixed) {
    return [node.fontName];
  }

  const segments = node.getStyledTextSegments(['fontName']);
  const seenFonts = new Set();
  const fonts = [];

  for (const segment of segments) {
    const key = `${segment.fontName.family}__${segment.fontName.style}`;
    if (seenFonts.has(key)) {
      continue;
    }

    seenFonts.add(key);
    fonts.push(segment.fontName);
  }

  return fonts;
};

const formatFontList = (fonts) => {
  return fonts.map((font) => `${font.family} ${font.style}`).join(', ');
};

const loadNodeFonts = async (node) => {
  if (node.hasMissingFont) {
    throw new Error('文本图层存在缺失字体，Figma 无法安全写回。');
  }

  const fonts = getFontList(node);
  for (const font of fonts) {
    await withTimeout(
      figma.loadFontAsync(font),
      FONT_LOAD_TIMEOUT_MS,
      `字体加载超时：${font.family} ${font.style}`
    );
  }

  return fonts;
};

const resolveTextNode = (nodeId) => {
  const selectedNode = getSelectedTextNodes().find((node) => node.id === nodeId);
  if (selectedNode) {
    return selectedNode;
  }

  const fallbackNode = figma.getNodeById(nodeId);
  if (fallbackNode && fallbackNode.type === 'TEXT') {
    return fallbackNode;
  }

  return fallbackNode || null;
};

const applyTranslations = async (translations) => {
  let appliedCount = 0;
  const failed = [];
  const total = translations.length;

  for (let index = 0; index < translations.length; index += 1) {
    const item = translations[index];
    const node = resolveTextNode(item.nodeId);
    postApplyProgress(index + 1, total, item.nodeId, node && 'name' in node ? node.name : undefined);

    if (!node) {
      failed.push({
        nodeId: item.nodeId,
        reason: 'NODE_NOT_FOUND',
        message: '节点已不存在，或当前页面无法访问该节点。'
      });
      continue;
    }

    if (node.type !== 'TEXT') {
      failed.push({
        nodeId: item.nodeId,
        reason: 'NODE_NOT_TEXT',
        message: `节点类型是 ${node.type}，不是文本图层。`
      });
      continue;
    }

    if (typeof item.translatedText !== 'string') {
      failed.push({
        nodeId: item.nodeId,
        reason: 'INVALID_TRANSLATED_TEXT',
        message: 'translatedText 不是字符串。'
      });
      continue;
    }

    let fonts;
    try {
      fonts = await loadNodeFonts(node);
    } catch (error) {
      failed.push({
        nodeId: item.nodeId,
        reason: 'FONT_LOAD_FAILED',
        message: `${node.name}：${error instanceof Error ? error.message : String(error)}`
      });
      continue;
    }

    try {
      node.characters = item.translatedText;
      if (node.characters !== item.translatedText) {
        throw new Error('写回后字符内容与目标文本不一致。');
      }
      appliedCount += 1;
    } catch (error) {
      failed.push({
        nodeId: item.nodeId,
        reason: 'TEXT_UPDATE_FAILED',
        message: `${node.name}：${error instanceof Error ? error.message : String(error)}；字体：${formatFontList(fonts)}`
      });
    }
  }

  const ok = failed.length === 0;

  figma.ui.postMessage({
    type: 'apply-result',
    ok,
    appliedCount,
    failed
  });

  if (appliedCount > 0 && failed.length === 0) {
    figma.notify(`已翻译 ${appliedCount} 个文本图层。`);
    return;
  }

  if (appliedCount > 0) {
    figma.notify(`已翻译 ${appliedCount} 个文本图层，${failed.length} 个失败。`);
    return;
  }

  figma.notify('没有成功写回任何文本。');
};

figma.ui.onmessage = async (msg) => {
  if (msg.type === 'request-selection') {
    postSelectionInfo();
    return;
  }

  if (msg.type === 'apply-translations') {
    if (!Array.isArray(msg.translations) || msg.translations.length === 0) {
      figma.ui.postMessage({
        type: 'apply-result',
        ok: false,
        appliedCount: 0,
        failed: [
          {
            reason: 'INVALID_TRANSLATIONS',
            message: '没有可写回的翻译结果。'
          }
        ]
      });
      return;
    }

    try {
      await applyTranslations(msg.translations);
    } catch (error) {
      figma.ui.postMessage({
        type: 'apply-result',
        ok: false,
        appliedCount: 0,
        failed: [
          {
            reason: 'UNEXPECTED_APPLY_ERROR',
            message: error instanceof Error ? error.message : String(error)
          }
        ]
      });
      figma.notify('回写翻译结果时发生错误。');
    }

    return;
  }

  if (msg.type === 'cancel') {
    figma.closePlugin();
  }
};

figma.on('selectionchange', postSelectionInfo);
postSelectionInfo();
