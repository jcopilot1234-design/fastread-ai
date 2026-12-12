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

    if (!cleanTitle || !cleanCode) {
      return res.status(400).json({ error: "請填寫書籍名稱及邀請碼" });
    }

    const { data: inviteRow, error: fetchError } = await supabase
      .from("invite_codes")
      .select("*")
      .eq("code", cleanCode)
      .single();

    if (fetchError || !inviteRow) {
      return res.status(404).json({ error: "無效的邀請碼" });
    }

    const currentQuota = Number(inviteRow.remaining_quota ?? 0);
    const currentUsed = Number(inviteRow.total_used ?? 0);
    const totalQuota = Number(inviteRow.total_quota ?? 100);

    if (currentQuota < 1) {
      return res.status(403).json({
        error: "邀請碼額度已用完",
        remaining_quota: 0,
        total_used: currentUsed,
        total_quota: totalQuota
      });
    }

    const isChinese = ["zh", "zh-tw", "zh-hk", "cn"].includes(String(lang).toLowerCase());

    const systemPrompt =
      mode === "quotes"
        ? isChinese
          ? "請用繁體中文提煉 3 句手機鎖屏金句，只回傳合法 JSON：{\"quotes\": [\"金句1\", \"金句2\", \"金句3\"]}"
          : "Distill 3 lockscreen quotes in English. Return valid JSON only: {\"quotes\": [\"Quote 1\", \"Quote 2\", \"Quote 3\"]}"
        : isChinese
          ? "請針對指定書籍用繁體中文提煉 10 個核心觀點與實例，不要英文翻譯。只回傳合法 JSON：{\"bookTitle\": \"書名\", \"takeaways\": [{\"id\": 1, \"title\": \"觀點標題\", \"concept\": \"核心概念\", \"example\": \"實例\"}]}"
          : "Distill 10 core takeaways with practical examples in English only. Return valid JSON only: {\"bookTitle\": \"Book Title\", \"takeaways\": [{\"id\": 1, \"title\": \"Takeaway Title\", \"concept\": \"Core concept\", \"example\": \"Practical example\"}]}";

    const userPrompt =
      mode === "quotes"
        ? `書籍：${cleanTitle}\n已選重點：${JSON.stringify(selectedPoints)}`
        : `書籍名稱：${cleanTitle}`;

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
        error: `AI 生成失敗：${JSON.stringify(dsRaw)}`,
        remaining_quota: currentQuota,
        total_used: currentUsed,
        total_quota: totalQuota
      });
    }

    const parsedResult = JSON.parse(dsRaw?.choices?.[0]?.message?.content || "{}");
    const updatedQuota = Math.max(0, currentQuota - 1);
    const updatedUsed = currentUsed + 1;

    await supabase
      .from("invite_codes")
      .update({
        remaining_quota: updatedQuota,
        total_used: updatedUsed
      })
      .eq("code", cleanCode);

    await supabase.from("extraction_logs").insert({
      code: cleanCode,
      book_title: cleanTitle
    });

    return res.status(200).json({
      ...parsedResult,
      remaining_quota: updatedQuota,
      total_used: updatedUsed,
      total_quota: totalQuota
    });
  } catch (err) {
    return res.status(500).json({ error: err?.message || "Server error" });
  }
}
