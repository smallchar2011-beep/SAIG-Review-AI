
import express from "express";
import OpenAI from "openai";
import { getStore } from "@edgeone/pages-blob";

const app = express();

app.use(express.json({ limit: "10mb" }));

// 雲端資料庫：EdgeOne Blob
const store = getStore({
  name: "saig-review-data",
  consistency: "strong"
});

const DATA_KEY = "reviews";

// AI 客戶端
let client;

function getAIClient() {
  if (!process.env.AI_API_KEY) {
    throw new Error("尚未設定 AI_API_KEY");
  }

  if (!client) {
    client = new OpenAI({
      apiKey: process.env.AI_API_KEY,
      baseURL: process.env.AI_BASE_URL
    });
  }

  return client;
}

// 管理密碼驗證：所有修改及 AI 操作都需要密碼
function requireAdmin(req, res, next) {
  const password = process.env.ADMIN_PASSWORD;
  const supplied = req.headers["x-admin-password"];

  if (!password) {
    return res.status(503).json({
      error: "系統尚未設定管理密碼"
    });
  }

  if (supplied !== password) {
    return res.status(401).json({
      error: "管理密碼錯誤或尚未登入"
    });
  }

  next();
}

// 讀取雲端評價
async function loadReviews() {
  const result = await store.get(DATA_KEY, {
    type: "json",
    consistency: "strong"
  });

  if (!result) return [];

  return result;
}

// 儲存雲端評價
async function saveReviews(reviews) {
  await store.setJSON(DATA_KEY, reviews);
}

// AI 回應解析
function getAIContent(raw) {
  const result = typeof raw === "string"
    ? JSON.parse(raw)
    : raw;

  return result?.choices?.[0]?.message?.content || "";
}

function parseAIJson(content) {
  const cleaned = content
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  return JSON.parse(cleaned);
}

// 系統狀態
app.get("/status", async (req, res) => {
  try {
    const reviews = await loadReviews();

    res.json({
      success: true,
      model: process.env.AI_MODEL,
      total: reviews.length
    });
  } catch (error) {
    console.error("讀取系統狀態失敗", error);
    res.status(500).json({ error: "系統狀態讀取失敗" });
  }
});

// 取得評價
app.get("/reviews", async (req, res) => {
  try {
    const reviews = await loadReviews();
    res.json({ success: true, reviews });
  } catch (error) {
    console.error("讀取評價失敗", error);
    res.status(500).json({ error: "評價讀取失敗" });
  }
});

// 匯入評價
app.post("/reviews/import", requireAdmin, async (req, res) => {
  try {
    const items = req.body.reviews;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        error: "沒有可匯入的評價"
      });
    }

    const reviews = await loadReviews();

    const imported = items.map(item => ({
      id: Date.now().toString() +
        Math.random().toString(36).slice(2, 7),
      customer: String(item.customer || "模擬顧客"),
      rating: Math.min(5, Math.max(1, Number(item.rating) || 3)),
      text: String(item.text || "").slice(0, 2000),
      sentiment: "pending",
      reply: "",
      status: "待分析",
      createdAt: new Date().toISOString()
    })).filter(item => item.text.trim());

    const updated = [...imported, ...reviews];

    await saveReviews(updated);

    res.json({
      success: true,
      imported: imported.length,
      reviews: updated
    });
  } catch (error) {
    console.error("匯入評價失敗", error);
    res.status(500).json({ error: "評價匯入失敗" });
  }
});

// AI 批次分析
app.post("/reviews/analyze", requireAdmin, async (req, res) => {
  try {
    const reviews = await loadReviews();
    const pending = reviews.filter(r => r.sentiment === "pending");

    if (!pending.length) {
      return res.json({
        success: true,
        analyzed: 0,
        reviews
      });
    }

    const batch = pending.slice(0, 50);

    const prompt = `
你是一位專業的小店顧客評價分析助手。

請分析以下顧客評價，並只返回 JSON，不要加入 Markdown。

分類規則：
positive = 好評
neutral = 中評
negative = 差評

請根據內容判斷，不可只看星等。
每筆評價必須保留原始 id。

輸出格式：
{
  "results": [
    {
      "id": "原始id",
      "sentiment": "positive",
      "reason": "分類原因",
      "issue": "主要問題或稱讚重點",
      "priority": "low"
    }
  ]
}

priority 只能是 low、medium、high。
疑似安全、食品衛生或嚴重服務問題，應列為 high。
不要捏造評價中沒有的事實。

評價資料：
${JSON.stringify(batch.map(r => ({
  id: r.id,
  rating: r.rating,
  text: r.text
})))}
`;

    const raw = await getAIClient().chat.completions.create({
      model: process.env.AI_MODEL,
      messages: [
        {
          role: "system",
          content: "你是嚴謹的顧客評價分析系統。輸出必須是有效 JSON。"
        },
        { role: "user", content: prompt }
      ],
      temperature: 0.2
    });

    const data = parseAIJson(getAIContent(raw));
    let count = 0;

    for (const result of data.results || []) {
      const review = reviews.find(r => r.id === result.id);

      if (!review) continue;

      if (!["positive", "neutral", "negative"].includes(result.sentiment)) {
        continue;
      }

      review.sentiment = result.sentiment;
      review.reason = result.reason || "";
      review.issue = result.issue || "";
      review.priority = ["low", "medium", "high"].includes(result.priority)
        ? result.priority
        : "medium";
      review.status = "待回覆";
      count++;
    }

    await saveReviews(reviews);

    res.json({
      success: true,
      analyzed: count,
      reviews
    });
  } catch (error) {
    console.error("AI 分析錯誤", error);
    res.status(500).json({
      error: "AI 評價分析失敗"
    });
  }
});

// AI 生成回覆
app.post("/reviews/:id/reply", requireAdmin, async (req, res) => {
  try {
    const reviews = await loadReviews();
    const review = reviews.find(r => r.id === req.params.id);

    if (!review) {
      return res.status(404).json({ error: "找不到評價" });
    }

    const tone = req.body.tone || "親切自然";

    const prompt = `
你是專業的小店客服回覆顧問。

請根據以下資訊撰寫一段繁體中文顧客評價回覆。

店家：陶仙居魚籽炸醬面
顧客評價：${review.text}
星等：${review.rating}
分類：${review.sentiment}
問題重點：${review.issue || "未指定"}
希望語氣：${tone}

要求：
1. 自然、真誠，不要制式套話。
2. 不可捏造店家已採取的改善措施。
3. 不與顧客爭辯。
4. 不洩露顧客個資。
5. 負評應先同理，必要時邀請顧客透過官方管道聯繫。
6. 字數約 50 至 120 字。
7. 只輸出回覆內容，不要解釋。
`;

    const raw = await getAIClient().chat.completions.create({
      model: process.env.AI_MODEL,
      messages: [
        {
          role: "system",
          content: "你是有同理心、專業且真誠的商家客服顧問。"
        },
        { role: "user", content: prompt }
      ],
      temperature: 0.7
    });

    const reply = getAIContent(raw).trim();

    if (!reply) {
      throw new Error("AI 沒有生成回覆");
    }

    review.reply = reply;
    review.status = "待店主確認";

    await saveReviews(reviews);

    res.json({ success: true, reply, review });
  } catch (error) {
    console.error("回覆生成錯誤", error);
    res.status(500).json({ error: "回覆生成失敗" });
  }
});

// 店主確認
app.post("/reviews/:id/approve", requireAdmin, async (req, res) => {
  try {
    const reviews = await loadReviews();
    const review = reviews.find(r => r.id === req.params.id);

    if (!review) {
      return res.status(404).json({ error: "找不到評價" });
    }

    if (typeof req.body.reply !== "string" || !req.body.reply.trim()) {
      return res.status(400).json({ error: "回覆內容不可空白" });
    }

    review.reply = req.body.reply.trim();
    review.status = "已確認，待人工發布";
    review.approvedAt = new Date().toISOString();

    await saveReviews(reviews);

    res.json({ success: true, review });
  } catch (error) {
    console.error("確認回覆失敗", error);
    res.status(500).json({ error: "確認回覆失敗" });
  }
});

// 拒絕回覆
app.post("/reviews/:id/reject", requireAdmin, async (req, res) => {
  try {
    const reviews = await loadReviews();
    const review = reviews.find(r => r.id === req.params.id);

    if (!review) {
      return res.status(404).json({ error: "找不到評價" });
    }

    review.status = "已拒絕";
    review.reply = "";

    await saveReviews(reviews);

    res.json({ success: true, review });
  } catch (error) {
    console.error("拒絕回覆失敗", error);
    res.status(500).json({ error: "拒絕回覆失敗" });
  }
});

// 修改回覆
app.post("/reviews/:id/edit", requireAdmin, async (req, res) => {
  try {
    const reviews = await loadReviews();
    const review = reviews.find(r => r.id === req.params.id);

    if (!review) {
      return res.status(404).json({ error: "找不到評價" });
    }

    if (typeof req.body.reply !== "string" || !req.body.reply.trim()) {
      return res.status(400).json({ error: "回覆內容不可空白" });
    }

    review.reply = req.body.reply.trim();
    review.status = "待店主確認";

    await saveReviews(reviews);

    res.json({ success: true, review });
  } catch (error) {
    console.error("修改回覆失敗", error);
    res.status(500).json({ error: "修改回覆失敗" });
  }
});

// EdgeOne Node Functions：匯出 Express，不啟動本機伺服器
export default app;
