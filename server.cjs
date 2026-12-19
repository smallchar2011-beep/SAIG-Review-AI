
require("dotenv").config();

const express = require("express");
const OpenAI = require("openai");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

const client = new OpenAI({
  apiKey: process.env.AI_API_KEY,
  baseURL: process.env.AI_BASE_URL
});

app.use(express.json({ limit: "10mb" }));
app.use(express.static(path.join(__dirname, "public")));

const DATA_DIR = path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "reviews.json");

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR);
}

function loadReviews() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  } catch {
    return [];
  }
}

function saveReviews(reviews) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(reviews, null, 2), "utf8");
}

let reviews = loadReviews();

function getAIContent(raw) {
  const result = typeof raw === "string" ? JSON.parse(raw) : raw;
  return result?.choices?.[0]?.message?.content || "";
}

function parseAIJson(content) {
  const cleaned = content
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/, "")
    .replace(/\s*```$/, "")
    .trim();

  return JSON.parse(cleaned);
}

// 系統狀態
app.get("/api/status", (req, res) => {
  res.json({
    success: true,
    model: process.env.AI_MODEL,
    total: reviews.length
  });
});

// 取得評價
app.get("/api/reviews", (req, res) => {
  res.json({ success: true, reviews });
});

// 匯入評價
app.post("/api/reviews/import", (req, res) => {
  const items = req.body.reviews;

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: "沒有可匯入的評價" });
  }

  const imported = items.map(item => ({
    id: Date.now().toString() + Math.random().toString(36).slice(2, 7),
    customer: String(item.customer || "模擬顧客"),
    rating: Math.min(5, Math.max(1, Number(item.rating) || 3)),
    text: String(item.text || "").slice(0, 2000),
    sentiment: "pending",
    reply: "",
    status: "待分析",
    createdAt: new Date().toISOString()
  })).filter(item => item.text.trim());

  reviews = [...imported, ...reviews];
  saveReviews(reviews);

  res.json({
    success: true,
    imported: imported.length,
    reviews
  });
});

// AI 批次分析
app.post("/api/reviews/analyze", async (req, res) => {
  try {
    const pending = reviews.filter(r => r.sentiment === "pending");

    if (!pending.length) {
      return res.json({ success: true, analyzed: 0 });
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

    const raw = await client.chat.completions.create({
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

    saveReviews(reviews);

    res.json({
      success: true,
      analyzed: count,
      reviews
    });

  } catch (error) {
    console.error("分析錯誤：", error.message);
    res.status(500).json({
      error: "AI 評價分析失敗",
      detail: error.message
    });
  }
});

// AI 生成回覆
app.post("/api/reviews/:id/reply", async (req, res) => {
  try {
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

    const raw = await client.chat.completions.create({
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

    if (!reply) throw new Error("AI 沒有生成回覆");

    review.reply = reply;
    review.status = "待店主確認";

    saveReviews(reviews);

    res.json({ success: true, reply, review });

  } catch (error) {
    console.error("回覆生成錯誤：", error.message);
    res.status(500).json({
      error: "回覆生成失敗",
      detail: error.message
    });
  }
});

// 店主審核
app.post("/api/reviews/:id/approve", (req, res) => {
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

  saveReviews(reviews);

  res.json({ success: true, review });
});

// 拒絕回覆
app.post("/api/reviews/:id/reject", (req, res) => {
  const review = reviews.find(r => r.id === req.params.id);

  if (!review) {
    return res.status(404).json({ error: "找不到評價" });
  }

  review.status = "已拒絕";
  review.reply = "";

  saveReviews(reviews);

  res.json({ success: true, review });
});

// 修改回覆
app.post("/api/reviews/:id/edit", (req, res) => {
  const review = reviews.find(r => r.id === req.params.id);

  if (!review) {
    return res.status(404).json({ error: "找不到評價" });
  }

  if (typeof req.body.reply !== "string" || !req.body.reply.trim()) {
    return res.status(400).json({ error: "回覆內容不可空白" });
  }

  review.reply = req.body.reply.trim();
  review.status = "待店主確認";

  saveReviews(reviews);

  res.json({ success: true, review });
});

// 啟動伺服器
app.listen(PORT, () => {
  console.log("--------------------------------");
  console.log("SAIG Smart Review AI 已啟動");
  console.log("網址：http://localhost:" + PORT);
  console.log("AI 模型：" + process.env.AI_MODEL);
  console.log("--------------------------------");
});
