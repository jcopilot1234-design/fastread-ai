import { createClient } from '@supabase/supabase-js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const deepseekApiKey = process.env.DEEPSEEK_API_KEY;

    if (!supabaseUrl || !supabaseServiceRoleKey) {
      return res.status(500).json({
        error: 'Server missing Supabase environment variables.',
        detail: `SUPABASE_URL set: ${Boolean(supabaseUrl)}, SUPABASE_SERVICE_ROLE_KEY set: ${Boolean(supabaseServiceRoleKey)}`
      });
    }

    if (!deepseekApiKey) {
      return res.status(500).json({
        error: 'Server missing DEEPSEEK_API_KEY.',
        detail: 'DEEPSEEK_API_KEY is not configured in Vercel Environment Variables.'
      });
    }

    const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);

    const { inviteCode, bookTitle, lang = 'zh', mode = 'summary', selectedPoints = [] } = req.body || {};
    const normalizedCode = (inviteCode || '').trim().toUpperCase();
    const cleanBookTitle = (bookTitle || '').trim();

    if (!normalizedCode) {
      return res.status(400).json({ error: 'Please enter an invite code.' });
    }
    if (!cleanBookTitle && mode !== 'quotes') {
      return res.status(400).json({ error: 'Please enter a book title.' });
    }

    // 1. Look up invite code in public.invite_codes
    const { data: codeRow, error: codeErr } = await supabase
      .from('invite_codes')
      .select('*')
      .eq('code', normalizedCode)
      .single();

    if (codeErr || !codeRow) {
      return res.status(401).json({
        error: 'Invalid invite code.',
        detail: codeErr?.message || 'No matching row found in invite_codes.'
      });
    }

    // 2. Check quota if columns exist on the row
    const hasQuotaColumn = typeof codeRow.remaining_quota === 'number';
    const isSubscribed = Boolean(codeRow.is_subscribed);
    if (!isSubscribed && hasQuotaColumn && codeRow.remaining_quota <= 0) {
      return res.status(403).json({
        error: 'Quota exhausted for this invite code.',
        detail: `remaining_quota is ${codeRow.remaining_quota}`
      });
    }

    // 3. Call DeepSeek API
    const systemPrompt = 'You are a concise reading assistant. Always reply with valid JSON only.';
    const userPrompt =
      mode === 'quotes'
        ? lang === 'en'
          ? `Based on the book "${cleanBookTitle}" and these selected takeaways: ${JSON.stringify(selectedPoints)}, craft 3 memorable golden quotes. Return JSON: {"quotes": ["...", "...", "..."]}.`
          : `根據書籍《${cleanBookTitle}》及以下已選重點：${JSON.stringify(selectedPoints)}，提煉3句最有共鳴的精華金句。請以JSON格式回覆：{"quotes": ["...", "...", "..."]}。`
        : lang === 'en'
          ? `Summarize the book "${cleanBookTitle}" into 5 core takeaways (each with "title", "concept", and "example") plus 3 golden quotes ("quotes"). Return JSON with keys: "book_title_en", "book_title_zh", "points" (array of objects), and "quotes" (array of strings).`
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

    // 4. Update quota & usage if those columns exist on invite_codes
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
      const { error: updErr } = await supabase
        .from('invite_codes')
        .update(updates)
        .eq('code', normalizedCode);

      if (updErr) {
        return res.status(500).json({
          error: 'Failed to update invite_codes quota.',
          detail: updErr.message
        });
      }
    }

    // 5. Log usage in extraction_logs
    const logPayload = {
      code: normalizedCode,
      book_title: cleanBookTitle || (codeRow.code ? `${normalizedCode} (${mode})` : mode)
    };
    const { error: logErr } = await supabase.from('extraction_logs').insert(logPayload);
    if (logErr) {
      return res.status(500).json({
        error: 'Failed to insert extraction log.',
        detail: logErr.message
      });
    }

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
