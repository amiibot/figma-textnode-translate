const fs = require('fs');
const path = require('path');
const http = require('http');

const loadEnvFile = () => {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) {
    return;
  }

  const content = fs.readFileSync(envPath, 'utf8');
  const lines = content.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) {
      continue;
    }

    const [, key, rawValue] = match;
    if (process.env[key] !== undefined) {
      continue;
    }

    let value = rawValue;
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    process.env[key] = value;
  }
};

loadEnvFile();

const port = Number(process.env.PORT || 3000);
const modelConfig = {
  apiUrl: process.env.TRANSLATION_API_URL,
  apiKey: process.env.TRANSLATION_API_KEY,
  model: process.env.TRANSLATION_MODEL
};

const sendJson = (res, statusCode, body) => {
  res.writeHead(statusCode, {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Private-Network': 'true',
    'Content-Type': 'application/json; charset=utf-8'
  });
  res.end(JSON.stringify(body));
};

const readJsonBody = async (req) => {
  const chunks = [];

  for await (const chunk of req) {
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) {
    return {};
  }

  return JSON.parse(raw);
};

const validateTranslateRequest = (body) => {
  if (!body || typeof body !== 'object') {
    return '请求体必须是 JSON 对象。';
  }

  if (typeof body.targetLanguage !== 'string' || body.targetLanguage.trim() === '') {
    return 'targetLanguage 是必填字段。';
  }

  if (!Array.isArray(body.items) || body.items.length === 0) {
    return 'items 必须是非空数组。';
  }

  for (const item of body.items) {
    if (!item || typeof item !== 'object') {
      return 'items 中的每一项都必须是对象。';
    }

    if (typeof item.nodeId !== 'string' || item.nodeId.trim() === '') {
      return '每个 item 都必须包含 nodeId。';
    }

    if (typeof item.text !== 'string') {
      return '每个 item 都必须包含 text 字符串。';
    }
  }

  return null;
};

const extractJson = (value) => {
  const trimmed = value.trim();

  if (trimmed.startsWith('{')) {
    return trimmed;
  }

  const fenceMatch = trimmed.match(/```json\s*([\s\S]*?)```/i) || trimmed.match(/```\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    return fenceMatch[1].trim();
  }

  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end !== -1 && end > start) {
    return trimmed.slice(start, end + 1);
  }

  throw new Error('模型没有返回可解析的 JSON。');
};

const mockTranslateItems = (targetLanguage, items) => {
  return items.map((item) => ({
    nodeId: item.nodeId,
    translatedText: `[${targetLanguage}] ${item.text}`
  }));
};

const translateWithOpenAICompatible = async (targetLanguage, items) => {
  const system = [
    'You are a translation engine.',
    'Translate each input string into the target language.',
    'Preserve meaning, line breaks, and list structure.',
    'Return JSON only.',
    'Use this exact schema: {"items":[{"nodeId":"...","translatedText":"..."}]}'
  ].join(' ');

  const user = JSON.stringify({
    targetLanguage,
    items
  });

  const response = await fetch(modelConfig.apiUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${modelConfig.apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: modelConfig.model,
      temperature: 0,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user }
      ]
    })
  });

  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    const message = payload?.error?.message || `Model request failed with HTTP ${response.status}`;
    throw new Error(message);
  }

  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || content.trim() === '') {
    throw new Error('模型响应里没有可用文本。');
  }

  const parsed = JSON.parse(extractJson(content));
  if (!parsed || !Array.isArray(parsed.items)) {
    throw new Error('模型返回的 JSON 缺少 items 数组。');
  }

  return parsed.items.map((item) => {
    if (!item || typeof item.nodeId !== 'string' || typeof item.translatedText !== 'string') {
      throw new Error('模型返回的 items 结构不正确。');
    }

    return {
      nodeId: item.nodeId,
      translatedText: item.translatedText
    };
  });
};

const translateItems = async (targetLanguage, items) => {
  if (modelConfig.apiUrl && modelConfig.apiKey && modelConfig.model) {
    return translateWithOpenAICompatible(targetLanguage, items);
  }

  return mockTranslateItems(targetLanguage, items);
};

const handleTranslate = async (req, res) => {
  let body;

  try {
    body = await readJsonBody(req);
  } catch (error) {
    sendJson(res, 400, {
      ok: false,
      error: {
        code: 'INVALID_JSON',
        message: error instanceof Error ? error.message : '请求 JSON 无法解析。'
      }
    });
    return;
  }

  const validationError = validateTranslateRequest(body);
  if (validationError) {
    sendJson(res, 400, {
      ok: false,
      error: {
        code: 'INVALID_REQUEST',
        message: validationError
      }
    });
    return;
  }

  try {
    const items = await translateItems(body.targetLanguage.trim(), body.items);

    sendJson(res, 200, {
      ok: true,
      targetLanguage: body.targetLanguage.trim(),
      mode: modelConfig.apiUrl && modelConfig.apiKey && modelConfig.model ? 'llm' : 'mock',
      items
    });
  } catch (error) {
    sendJson(res, 500, {
      ok: false,
      error: {
        code: 'MODEL_REQUEST_FAILED',
        message: error instanceof Error ? error.message : '翻译失败。'
      }
    });
  }
};

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Private-Network': 'true'
    });
    res.end();
    return;
  }

  if (req.method === 'GET' && req.url === '/ping') {
    sendJson(res, 200, {
      ok: true,
      message: `hello from localhost:${port}`,
      mode: modelConfig.apiUrl && modelConfig.apiKey && modelConfig.model ? 'llm' : 'mock',
      timestamp: new Date().toISOString()
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/translate') {
    handleTranslate(req, res);
    return;
  }

  sendJson(res, 404, {
    ok: false,
    error: 'Not Found'
  });
});

server.listen(port, () => {
  const mode = modelConfig.apiUrl && modelConfig.apiKey && modelConfig.model ? 'llm' : 'mock';
  console.log(`listening on http://localhost:${port} (${mode} mode)`);
});
