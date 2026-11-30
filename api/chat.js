import https from 'node:https';

function postJson(hostname, path, headers, payloadObj) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(payloadObj);
    const req = https.request(
      {
        hostname,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          ...headers
        }
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          try {
            resolve({
              ok: res.statusCode >= 200 && res.statusCode < 300,
              status: res.statusCode,
              data: JSON.parse(raw)
            });
          } catch (e) {
            reject(new Error('সার্ভার রেসপন্স পড়া যায়নি'));
          }
        });
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function detectMcqRequest({ message = '', chapter = '', isMcq = false }) {
  const text = `${message} ${chapter}`;
  return (
    Boolean(isMcq) ||
    (Boolean(chapter) && (text.includes('MCQ') || text.includes('"options"') || text.includes('JSON'))) ||
    (text.includes('MCQ') && text.includes('"options"') && text.includes('"ans"'))
  );
}

function normalizeBanglaText(str) {
  return String(str || '')
    .replace(/^[কখগঘabcdABCD][).:\-\s]+/, '')
    .replace(/['"“”‘’।.,]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function resolveVerifiedAnswerIndex(options, rawAns, correctAnswerText, expText) {
  const normOpts = options.map(normalizeBanglaText);
  if (correctAnswerText && typeof correctAnswerText === 'string') {
    const target = normalizeBanglaText(correctAnswerText);
    if (target) {
      const exactIdx = normOpts.findIndex((o) => o === target);
      if (exactIdx !== -1) return exactIdx;
      const partialIdx = normOpts.findIndex((o) => o.includes(target) || target.includes(o));
      if (partialIdx !== -1) return partialIdx;
    }
  }
  const idx = Number.isInteger(rawAns) && rawAns >= 0 && rawAns <= 3 ? rawAns : 0;
  if (expText && typeof expText === 'string') {
    const normExp = normalizeBanglaText(expText);
    const matched = [];
    normOpts.forEach((optNorm, i) => {
      if (optNorm.length >= 2 && normExp.includes(optNorm)) matched.push(i);
    });
    if (matched.length === 1 && matched[0] !== idx) return matched[0];
  }
  return idx;
}

function repairStringLiterals(jsonLikeText) {
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < jsonLikeText.length; i++) {
    const ch = jsonLikeText[i];
    if (escaped) {
      if (!/["\\/bfnrtu]/.test(ch)) {
        out = out.slice(0, -1) + '\\\\' + ch;
      } else {
        out += ch;
      }
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      if (!inString) out += '\\\\';
      else { out += ch; escaped = true; }
      continue;
    }
    if (ch === '"') {
      if (!inString) { inString = true; out += ch; }
      else {
        let j = i + 1;
        while (j < jsonLikeText.length && /\s/.test(jsonLikeText[j])) j++;
        const nextChar = jsonLikeText[j];
        if (nextChar === ':' || nextChar === ',' || nextChar === ']' || nextChar === '}' || j >= jsonLikeText.length) {
          inString = false;
          out += ch;
        } else {
          out += '\\"';
        }
      }
      continue;
    }
    if (inString && (ch === '\n' || ch === '\r')) {
      if (ch === '\r' && jsonLikeText[i + 1] === '\n') i++;
      out += '\\n';
      continue;
    }
    out += ch;
  }
  if (inString) out += '"';
  return out;
}

function normalizeQuestionItem(item) {
  if (!item || typeof item.q !== 'string' || !Array.isArray(item.options)) return null;
  const opts = item.options
    .slice(0, 4)
    .map((o) => String(o ?? '').replace(/^[কখগঘ][).:\-\s]+/, '').trim());
  while (opts.length < 4) opts.push('কোনোটিই নয়');
  const exp = String(item.exp ?? '').trim();
  const verifiedAns = resolveVerifiedAnswerIndex(opts, item.ans, item.correct_answer, exp);
  let finalExp = exp;
  const correctOptText = opts[verifiedAns];
  if (finalExp && correctOptText && !normalizeBanglaText(finalExp).includes(normalizeBanglaText(correctOptText))) {
    finalExp = `সঠিক উত্তর: ${correctOptText}। ${finalExp}`;
  }
  return { q: item.q.trim(), options: opts, ans: verifiedAns, exp: finalExp };
}

function sanitizeMcqJson(rawText) {
  let cleaned = String(rawText || '')
    .replace(/```json|```/gi, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ')
    .trim();

  const firstObj = cleaned.indexOf('{');
  const firstArr = cleaned.indexOf('[');
  if (firstArr !== -1 && (firstObj === -1 || firstArr < firstObj)) {
    const lastArr = cleaned.lastIndexOf(']');
    cleaned = lastArr > firstArr ? cleaned.slice(firstArr, lastArr + 1) : cleaned.slice(firstArr);
  } else if (firstObj !== -1) {
    const lastObj = cleaned.lastIndexOf('}');
    cleaned = lastObj > firstObj ? cleaned.slice(firstObj, lastObj + 1) : cleaned.slice(firstObj);
  }

  const candidate = repairStringLiterals(cleaned)
    .replace(/"\s+"/g, '", "')
    .replace(/,\s*([\]}])/g, '$1');

  try {
    const parsed = JSON.parse(candidate);
    const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.questions) ? parsed.questions : null;
    if (arr && arr.length > 0) {
      const validItems = arr.map(normalizeQuestionItem).filter((x) => x && x.q.length > 0);
      if (validItems.length > 0) return JSON.stringify(validItems);
    }
  } catch (_) {}

  const objects = [];
  let depth = 0, objStart = -1, inStr = false, esc = false;
  for (let i = 0; i < candidate.length; i++) {
    const c = candidate[i];
    if (esc) { esc = false; continue; }
    if (c === '\\') { esc = true; continue; }
    if (c === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (c === '{') { if (depth === 0) objStart = i; depth++; }
    else if (c === '}') {
      depth--;
      if (depth === 0 && objStart !== -1) {
        const piece = candidate.slice(objStart, i + 1).replace(/,\s*([\]}])/g, '$1');
        try {
          const normalized = normalizeQuestionItem(JSON.parse(piece));
          if (normalized && normalized.q.length > 0) objects.push(normalized);
        } catch (_) {}
        objStart = -1;
      }
    }
  }
  return objects.length > 0 ? JSON.stringify(objects) : null;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { message, chapter, image, history = [], isMcq = false } = req.body || {};
  const apiKey = (process.env.GROQ_API_KEY || '').replace(/[^a-zA-Z0-9_.-]/g, '');
  if (!apiKey) {
    return res.status(500).json({ error: 'GROQ_API_KEY সেট করা নেই। Vercel Settings-এ যোগ করো।' });
  }

  const mcqMode = detectMcqRequest({ message, chapter, isMcq });

  const systemInstruction = mcqMode
    ? `তুমি বাংলাদেশের নবম-দশম (SSC) শ্রেণির NCTB পাঠ্যবই অনুসারে একজন অত্যন্ত নির্ভুল জীববিজ্ঞান শিক্ষক (BioAI)।
নিয়ম:
১. প্রতিটি প্রশ্ন, বৈজ্ঞানিক নাম, অঙ্গ বা শারীরবৃত্তীয় তথ্য NCTB জীববিজ্ঞান পাঠ্যবই অনুযায়ী ১০০% সঠিক হতে হবে।
২. প্রথমে "correct_answer" ফিল্ডে সঠিক অপশনের হুবহু লেখা লিখবে, তারপর "ans" ফিল্ডে (0, 1, 2 বা 3) সঠিক ইনডেক্স দেবে এবং "exp" ফিল্ডে সঠিক ব্যাখ্যা লিখবে।
৩. কোনো Markdown বা অতিরিক্ত লেখা ছাড়া শুধুমাত্র নিচের JSON অবজেক্টে উত্তর দেবে:
{"questions":[{"q":"প্রশ্ন","options":["অপশন ০","অপশন ১","অপশন ২","অপশন ৩"],"correct_answer":"অপশন ০","ans":0,"exp":"সঠিক ব্যাখ্যা"}]}`
    : `তুমি বাংলাদেশের নবম-দশম (SSC) শ্রেণির NCTB পাঠ্যবই অনুসারে একজন অভিজ্ঞ ও বন্ধুত্বপূর্ণ জীববিজ্ঞান শিক্ষক (BioAI)।
তোমার কাজ:
1. সহজ, প্রাঞ্জল ও শুদ্ধ বাংলায় জীববিজ্ঞানের জটিল বিষয়, প্রক্রিয়া ও বৈজ্ঞানিক নামসমূহ ধাপে ধাপে বুঝিয়ে দেওয়া।
2. উত্তর সাজানোর জন্য এই বিশেষ ফরম্যাট ব্যবহার করবে (কোনো Markdown ** বা # ব্যবহার করবে না):
   - মূল শিরোনামের লাইনের শুরুতে [H] লিখবে। (যেমন: [H] কোষ বিভাজনের ধাপসমূহ)
   - উপ-শিরোনামের শুরুতে [S] লিখবে।
   - গুরুত্বপূর্ণ বৈজ্ঞানিক সংকেত, বিক্রিয়া বা মূল সূত্রের লাইনের শুরুতে [E] লিখবে। (যেমন: [E] 6CO₂ + 12H₂O → C₆H₁₂O₆ + 6O₂ + 6H₂O)
   - পয়েন্ট বা বৈশিষ্ট্যের তালিকার শুরুতে [L] লিখবে।
3. প্রয়োজনীয় ক্ষেত্রে সৃজনশীল (জ্ঞানমূলক, অনুধাবনমূলক, প্রয়োগ ও উচ্চতর দক্ষতা) প্রশ্নের আদলে উত্তর সাজাবে।`;

  let promptText = message || '';
  if (chapter && !promptText.includes(chapter)) {
    promptText = `[অধ্যায়: ${chapter}]\n${promptText}`;
  }
  if (isMcq && !promptText.trim()) {
    promptText = `${chapter ? chapter + ' অধ্যায়ের' : 'নবম-দশম জীববিজ্ঞানের'} ওপর ৫টি গুরুত্বপূর্ণ MCQ প্রশ্ন তৈরি করো (উত্তর ও ব্যাখ্যাসহ)।`;
  }
  if (mcqMode) {
    promptText += `\n\nগুরুত্বপূর্ণ নির্দেশনা: উত্তরটি অবশ্যই {"questions": [...]} আকারের valid JSON object হিসেবে দেবে।`;
  }

  const messages = [{ role: 'system', content: systemInstruction }];
  if (!mcqMode) {
    for (const h of (Array.isArray(history) ? history : []).slice(-6)) {
      messages.push({ role: h.role === 'user' ? 'user' : 'assistant', content: h.text });
    }
  }

  if (image) {
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: promptText || 'ছবির প্রশ্নটি সমাধান করে বুঝিয়ে দাও।' },
        { type: 'image_url', image_url: { url: image } }
      ]
    });
  } else {
    messages.push({ role: 'user', content: promptText });
  }

  const groqModels = image
    ? ['qwen/qwen3.8-27b', 'meta-llama/llama-4-scout-17b-16e-instruct']
    : ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'];

  let lastError = '';
  for (const model of groqModels) {
    try {
      const host = ['api', 'groq', 'com'].join('.');
      const payload = {
        model,
        messages,
        temperature: mcqMode ? 0.15 : 0.5,
        max_tokens: 8192
      };
      if (mcqMode && !image) {
        payload.response_format = { type: 'json_object' };
      }

      const result = await postJson(
        host,
        '/openai/v1/chat/completions',
        { Authorization: 'Bearer ' + apiKey },
        payload
      );

      if (!result.ok || result.data.error) {
        lastError = result.data?.error?.message || `HTTP ${result.status}`;
        continue;
      }

      const rawReply = result.data?.choices?.at(0)?.message?.content;
      if (!rawReply) continue;

      if (mcqMode) {
        const cleanJson = sanitizeMcqJson(rawReply);
        if (!cleanJson) {
          lastError = 'মডেল থেকে বৈধ JSON পাওয়া যায়নি';
          continue;
        }
        return res.status(200).json({ reply: cleanJson });
      }

      return res.status(200).json({ reply: rawReply });
    } catch (err) {
      lastError = err.message;
    }
  }

  return res.status(500).json({ error: 'Groq API ত্রুটি: ' + lastError });
}
