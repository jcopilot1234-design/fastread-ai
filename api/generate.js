import { createClient } from '@supabase/supabase-js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const supabaseUrl = (process.env.SUPABASE_URL || '').trim();
    const supabaseKey = (
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.SUPABASE_SECRET_KEY ||
      process.env.SUPABASE_ANON_KEY ||
      ''
    ).trim();
    const deepseekApiKey = (process.env.DEEPSEEK_API_KEY || '').trim();

    if (!supabaseUrl || !supabaseKey) {
      return res.status(500).json({
        error: 'Server missing Supabase environment variables.',
        detail: `SUPABASE_URL=${Boolean(supabaseUrl)}, key_present=${Boolean(supabaseKey)}`
      });
    }

    if (!deepseekApiKey) {
      return res.status(500).json({
        error: 'Server missing DEEPSEEK_API_KEY.',
        detail: 'DEEPSEEK_API_KEY is not set in Vercel.'
      });
    }

    const supabase = createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false, autoRefreshToken: false }
    });

    const {
      inviteCode,
      bookTitle,
      lang = 'zh',
      mode = 'summary',
      selectedPoints = []
    } = req.body || {};

    const normalizedCode = String(inviteCode || '').trim().toUpperCase();
    const cleanBookTitle = String(bookTitle || '').trim();

    if (!normalizedCode) {
      return res.status(400).json({ error: 'Please enter an invite code.' });
    }
    if (!cleanBookTitle && mode !== 'quotes') {
      return res.status(400).json({ error: 'Please enter a book title.' });
    }

    const { data: codeRow, error: codeErr } = await supabase
      .from('invite_codes')
      .select('*')
      .eq('code', normalizedCode)
      .maybeSingle();

    if (codeErr) {
      return res.status(401).json({
        error: 'Invalid invite code.',
        detail: codeErr.message
      });
    }

    if (!codeRow) {
      return res.status(401).json({
        error: 'Invalid invite code.',
        detail: `Code "${normalizedCode}" was not found in public.invite_codes.`
      });
    }

    const hasQuotaColumn = typeof codeRow.remaining_quota === 'number';
    const isSubscribed = Boolean(codeRow.is_subscribed);
    if (!isSubscribed && hasQuotaColumn && codeRow.remaining_quota <= 0) {
      return res.status(403).json({
        error: 'Quota exhausted for this invite code.',
        detail: `remaining_quota is ${codeRow.remaining_quota}`
      });
    }

    const systemPrompt = 'You are a concise reading assistant. Always reply with valid JSON only.';
    const userPrompt =
      mode === 'quotes'
        ? lang === 'en'
          ? `Based on the book "${cleanBookTitle}" and these selected takeaways: ${JSON.stringify(selectedPoints)}, craft 3 memorable golden quotes. Return JSON: {"quotes": ["...", "...", "..."]}.`
          : `根據書籍《${cleanBookTitle}》及以下已選重點：${JSON.stringify(selectedPoints)}，提煉3句最有共鳴的精華金句。請以JSON格式回覆：{"quotes": ["...", "...", "..."]}。`
        : lang === 'en'
          ? `Summarize the book "${cleanBookTitle}" into 10 core takeaways (each with "title", "concept", and "example") plus 3 golden quotes ("quotes"). Return JSON with keys: "book_title_en", "book_title_zh", "points" (array of objects), and "quotes" (array of strings).`
          : `請為書籍《${cleanBookTitle}》提煉5個核心重點（每個包含"title"、"concept"、"example"）及3句精華金句（"quotes"）。請以JSON格式回覆，包含欄位："book_title_zh"、"book_title_en"、"points"（物件陣列）、"quotes"（字串陣列）。`;

    const dsRes = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${deepseekApiKey}`
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        response_format: { type: 'json_object' }
      })
    });

    if (!dsRes.ok) {
      const errText = await dsRes.text();
      return res.status(502).json({
        error: 'DeepSeek API error',
        detail: errText
      });
    }

    const dsData = await dsRes.json();
    const rawContent = dsData?.choices?.[0]?.message?.content || '{}';
    const parsed = JSON.parse(rawContent);

    const updates = {};
    let nextQuota = hasQuotaColumn ? codeRow.remaining_quota : undefined;

    if (!isSubscribed && hasQuotaColumn) {
      nextQuota = Math.max(0, codeRow.remaining_quota - 1);
      updates.remaining_quota = nextQuota;
    }
    if (typeof codeRow.total_used === 'number') {
      updates.total_used = codeRow.total_used + 1;
    }
    if (Object.keys(updates).length > 0) {
      await supabase.from('invite_codes').update(updates).eq('code', normalizedCode);
    }

    await supabase.from('extraction_logs').insert({
      code: normalizedCode,
      book_title: cleanBookTitle || `${normalizedCode} (${mode})`
    });

    return res.status(200).json({
      ...parsed,
      remaining_quota: nextQuota,
      is_subscribed: isSubscribed
    });
  } catch (err) {
    return res.status(500).json({
      error: 'Server error',
      detail: err?.message || String(err)
    });
  }
}
