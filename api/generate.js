import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { inviteCode, bookTitle, lang = 'zh' } = req.body || {};
    const normalizedCode = (inviteCode || '').trim().toUpperCase();

    if (!normalizedCode) {
      return res.status(400).json({ error: 'Please enter an invite code.' });
    }
    if (!bookTitle || !bookTitle.trim()) {
      return res.status(400).json({ error: 'Please enter a book title.' });
    }

    // 1. Check invite code and remaining quota in Supabase
    const { data: codeRow, error: codeErr } = await supabase
      .from('invite_codes')
      .select('*')
      .eq('code', normalizedCode)
      .single();

    if (codeErr || !codeRow) {
      return res.status(401).json({ error: 'Invalid invite code.' });
    }

    if (!codeRow.is_subscribed && (codeRow.remaining_quota ?? 0) <= 0) {
      return res.status(403).json({ error: 'Quota exhausted for this invite code.' });
    }

    // 2. Call DeepSeek API securely from the server
    const prompt =
      lang === 'en'
        ? `Summarize the book "${bookTitle.trim()}" into 5 concise key takeaways and 3 memorable golden quotes. Return JSON with keys: "book_title_en", "book_title_zh", "takeaways" (array of strings), and "quotes" (array of strings).`
        : `請為書籍《${bookTitle.trim()}》提煉5個核心重點（takeaways）及3句適合做手機桌布的金句（quotes）。請以JSON格式回覆，包含欄位："book_title_zh"、"book_title_en"、"takeaways"（字串陣列）、"quotes"（字串陣列）。`;

    const dsRes = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}`,
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [
          { role: 'system', content: 'You are a concise reading assistant. Always output valid JSON only.' },
          { role: 'user', content: prompt },
        ],
        response_format: { type: 'json_object' },
      }),
    });

    if (!dsRes.ok) {
      const errText = await dsRes.text();
      return res.status(502).json({ error: 'DeepSeek API error', detail: errText });
    }

    const dsData = await dsRes.json();
    const parsed = JSON.parse(dsData.choices[0].message.content);

    // 3. Deduct quota (if not subscribed) & increment total_used
    const updatedQuota = codeRow.is_subscribed
      ? codeRow.remaining_quota
      : Math.max(0, (codeRow.remaining_quota || 0) - 1);

    await supabase
      .from('invite_codes')
      .update({
        remaining_quota: updatedQuota,
        total_used: (codeRow.total_used || 0) + 1,
      })
      .eq('code', normalizedCode);

    // 4. Log usage in extraction_logs
    await supabase.from('extraction_logs').insert({
      code: normalizedCode,
      book_title: bookTitle.trim(),
      book_title_zh: parsed.book_title_zh || null,
      book_title_en: parsed.book_title_en || null,
      lang,
    });

    return res.status(200).json({
      ...parsed,
      remaining_quota: updatedQuota,
      is_subscribed: codeRow.is_subscribed,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Server error' });
  }
}
