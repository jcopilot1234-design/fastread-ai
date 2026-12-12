import { createClient } from "@supabase/supabase-js";

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const {
      bookTitle,
      inviteCode,
      lang = "zh",
      mode = "summary",
      selectedPoints = []
    } = req.body || {};

    const cleanTitle = (bookTitle || "").trim();
    const cleanCode = (inviteCode || "").trim().toUpperCase();

    if (!cleanTitle) {
      return res.status(400).json({ error: "請輸入書籍名稱 / Please enter a book title" });
    }

    if (!cleanCode) {
      return res.status(400).json({ error: "請輸入專屬邀請碼 / Please enter an invite code" });
    }

    // 1. Verify invite code & check remaining quota in Supabase
    const { data: inviteRow, error: fetchError } = await supabase
      .from("invite_codes")
      .select("*")
      .eq("code", cleanCode)
      .single();

    if (fetchError || !inviteRow) {
      return res.status(404).json({ error: "無效的邀請碼 / Invalid invite code" });
    }

    const currentQuota = Number(inviteRow.remaining_quota ?? 0);
    const currentUsed = Number(inviteRow.total_used ?? 0);

    if (currentQuota < 1) {
      return res.status(403).json({
        error: "邀請碼額度已用完 / Invite code quota exhausted",
        remaining_quota: 0,
        total_used: currentUsed
      });
    }

    // 2. Build prompt (CN-only when Chinese is requested)
    const isChinese = ["zh", "zh-tw", "zh-hk", "cn"].includes(String(lang).toLowerCase());

    const systemPrompt =
      mode === "quotes"
        ? isChinese
          ? "你是一位精煉書摘編輯。請根據提供的書籍與重點，用繁體中文提煉 3 句適合做手機鎖屏桌布的精華金句。只回傳合法 JSON，格式：{\"quotes\": [\"金句1\", \"金句2\", \"金句3\"]}。"
          : "You are a concise book editor. Distill 3 lockscreen-ready quotes based on the book and selected points. Return valid JSON only: {\"quotes\": [\"Quote 1\", \"Quote 2\", \"Quote 3\"]}."
        : isChinese
          ? "你是一位高效說書編輯。請針對指定書籍，用繁體中文提煉 10 個核心觀點與生活/職場實例。不要生成英文翻譯。只回傳合法 JSON，格式：{\"bookTitle\": \"書名\", \"takeaways\": [{\"id\": 1, \"title\": \"觀點標題\", \"concept\": \"核心概念說明\", \"example\": \"生活或職場實例\"}]}。"
          : "You are a concise book summarizer. Distill 10 core takeaways with practical real-life/work examples for the requested book in English only. Return valid JSON only: {\"bookTitle\": \"Book Title\", \"takeaways\": [{\"id\": 1, \"title\": \"Takeaway Title\", \"concept\": \"Core concept\", \"example\": \"Practical example\"}]}.";

    const userPrompt =
      mode === "quotes"
        ? `書籍：${cleanTitle}\n已選重點：${JSON.stringify(selectedPoints)}`
        : `書籍名稱：${cleanTitle}`;

    // 3. Call DeepSeek once
    const dsResponse = await fetch("https://api.deepseek.com/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}`
      },
      body: JSON.stringify({
        model: "deepseek-chat",
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt }
        ],
        response_format: { type: "json_object" },
        temperature: 0.7
      })
    });

    const dsRaw = await dsResponse.json();

    if (!dsResponse.ok) {
      return res.status(dsResponse.status).json({
        error: `DeepSeek API error (${JSON.stringify(dsRaw)})`,
        remaining_quota: currentQuota,
        total_used: currentUsed
      });
    }

    const contentText = dsRaw?.choices?.[0]?.message?.content || "{}";
    const parsedResult = JSON.parse(contentText);

    // 4. Deduct exactly 1 quota unit, increment total_used by 1, and insert 1 extraction_logs row
    const quotaCost = 1;
    const updatedQuota = Math.max(0, currentQuota - quotaCost);
    const updatedUsed = currentUsed + quotaCost;

    const { error: updateError } = await supabase
      .from("invite_codes")
      .update({
        remaining_quota: updatedQuota,
        total_used: updatedUsed
      })
      .eq("code", cleanCode);

    if (updateError) {
      console.error("Failed to update invite_codes:", updateError);
    }

    const { error: logError } = await supabase.from("extraction_logs").insert({
      code: cleanCode,
      book_title: cleanTitle
    });

    if (logError) {
      console.error("Failed to insert extraction_logs:", logError);
    }

    // 5. Return result + updated quota info
    return res.status(200).json({
      ...parsedResult,
      remaining_quota: updatedQuota,
      total_used: updatedUsed
    });
  } catch (err) {
    console.error("Server error in /api/generate:", err);
    return res.status(500).json({
      error: err?.message || "Internal server error"
    });
  }
}
