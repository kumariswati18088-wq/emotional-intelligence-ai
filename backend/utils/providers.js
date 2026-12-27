const axios = require("axios");

const AVATAR_MAP = {
  GIRL1: () => process.env.GIRL1_AVATAR_ID,
  GIRL2: () => process.env.GIRL2_AVATAR_ID,
  BOY1: () => process.env.BOY1_AVATAR_ID,
  BOY2: () => process.env.BOY2_AVATAR_ID,
};

const VOICE_MAP = {
  ADAM: () => process.env.VOICE_ADAM,
  GIGI: () => process.env.VOICE_GIGI,
  MATILDA: () => process.env.VOICE_MATILDA,
};

function resolveAvatarId(key) {
  const fn = AVATAR_MAP[key];
  return fn ? fn() : null;
}

function resolveVoiceId(key) {
  const fn = VOICE_MAP[key];
  return fn ? fn() : null;
}

// ============================================================
// HUME AI — TEXT EMOTION DETECTION
// ============================================================

async function detectEmotion(text) {
  try {
    if (!process.env.HUME_API_KEY) {
      return heuristicEmotion(text);
    }

    const headers = {
      "X-Hume-Api-Key": process.env.HUME_API_KEY,
      "Content-Type": "application/json",
    };

    // Hume Batch API is asynchronous: first create a job, then fetch its predictions.
    const submitted = await axios.post(
      "https://api.hume.ai/v0/batch/jobs",
      { models: { language: {} }, text: [text] },
      { headers, timeout: 5000 }
    );

    const jobId = submitted.data?.job_id;
    if (!jobId) {
      console.warn("Hume did not return a job_id; using local emotion fallback.");
      return heuristicEmotion(text);
    }

    // Allow a short processing window; never block chat for long on emotion detection.
    let predictionData = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, 700));
      }
      try {
        const result = await axios.get(
          `https://api.hume.ai/v0/batch/jobs/${encodeURIComponent(jobId)}/predictions`,
          { headers, timeout: 2500 }
        );
        predictionData = result.data;
        if (predictionData) break;
      } catch (pollError) {
        const status = pollError?.response?.status;
        // A job may not be ready yet; retry briefly, but don't hide auth or other errors.
        if (status && status !== 404 && status !== 409) throw pollError;
      }
    }

    const foundEmotions = [];
    const visited = new Set();
    function collectEmotionArrays(value) {
      if (!value || typeof value !== "object" || visited.has(value)) return;
      visited.add(value);
      if (Array.isArray(value)) {
        if (value.length && value.some((item) => item && typeof item.name === "string" && Number.isFinite(Number(item.score)))) {
          foundEmotions.push(value);
        }
        for (const item of value) collectEmotionArrays(item);
        return;
      }
      for (const child of Object.values(value)) collectEmotionArrays(child);
    }
    collectEmotionArrays(predictionData);

    const emotions = foundEmotions[0];
    if (emotions?.length) {
      const top = [...emotions].sort(
        (a, b) => (Number(b.score) || 0) - (Number(a.score) || 0)
      )[0];
      if (top?.name) return normalizeEmotion(top.name);
    }

    return heuristicEmotion(text);
  } catch (err) {
    console.warn(
      "Hume emotion detection failed:",
      err?.response?.data || err?.message || err
    );
    return heuristicEmotion(text);
  }
}

function normalizeEmotion(rawName) {
  const map = {
    joy: "Joy",
    happiness: "Joy",
    amusement: "Laughing",
    sadness: "Sadness",
    distress: "Distress",
    anger: "Anger",
    fear: "Fear",
    surprise: "Surprise",
    calmness: "Neutral",
    contentment: "Neutral",
    relief: "Relief",
    anxiety: "Anxiety",
    disappointment: "Disappointment",
    frustration: "Frustration",
    love: "Love",
    admiration: "Admiration",
    gratitude: "Gratitude",
  };

  const key = String(rawName || "").trim().toLowerCase();

  return map[key] || rawName || "Neutral";
}

// Backup emotion detection if Hume is unavailable.
function heuristicEmotion(text) {
  const t = String(text || "").toLowerCase();

  if (/(laugh|laughing|make me laugh|tell me a joke|giggle|haha|hahaha|lol|lmao|funny|hilarious|हँस|हंस|मुझे हँसा|मुझे हंसा)/.test(t)) {
    return "Laughing";
  }

  if (/(cry|crying|make me cry|pretend to cry|sob|sobbing|weep|tears|😭|रो रहा|रो रही|रोना|रोने|आंसू)/.test(t)) {
    return "Crying";
  }

  if (/(sad|depressed|depress|down|hurt|lonely|unhappy|miserable|upset|दुखी|उदास|परेशान|अकेला|अकेली)/.test(t)) {
    return "Sadness";
  }

  if (/(angry|anger|furious|mad|annoyed|irritated|गुस्सा|नाराज़|नाराज|चिढ़)/.test(t)) {
    return "Anger";
  }

  if (/(scared|afraid|fear|anxious|anxiety|worried|nervous|डर|डरा|डरी|चिंता|घबराहट|घबरा)/.test(t)) {
    return "Fear";
  }

  if (/(shock|shocking|shocked|surprise|surprising|surprised|astonish|astonishing|wow|omg|unexpected|😲|😱|हैरान|आश्चर्य|चौंका|चौंको)/.test(t)) {
    return "Surprise";
  }

  if (/(happy|happiness|great|excited|awesome|love|glad|khush|khushi|maza|mast|khus|खुश|खुशी|बहुत अच्छा|प्यार|उत्साहित)/.test(t)) {
    return "Joy";
  }

  if (/(thank you|thanks|grateful|thankful|धन्यवाद|शुक्रिया)/.test(t)) {
    return "Gratitude";
  }

  return "Neutral";
}

// ============================================================
// GEMINI — MULTILINGUAL EMOTIONAL AI REPLY
// ============================================================

async function generateReply({
  message,
  emotion,
  language,
  history = [],
  attachments = [],
}) {
  const languageNames = {
    en: "English",
    hi: "Hindi",
    bn: "Bengali",
    ta: "Tamil",
    te: "Telugu",
    mr: "Marathi",
    gu: "Gujarati",
    pa: "Punjabi",
    ur: "Urdu",
    kn: "Kannada",
    ml: "Malayalam",
    or: "Odia",
    as: "Assamese",
    ne: "Nepali",
    es: "Spanish",
    fr: "French",
    de: "German",
    ja: "Japanese",
    ko: "Korean",
    zh: "Chinese",
    ar: "Arabic",
    pt: "Portuguese",
    ru: "Russian",
  };

  const configuredLanguage = languageNames[language] || null;

  // Gemini is preferred, but do not abort here: Groq must remain usable
  // when Gemini is unconfigured or its free quota is exhausted.

  const emotionalContext = emotion || "Neutral";

  const systemInstruction = `
You are Aura, an emotionally intelligent AI companion.

YOUR MOST IMPORTANT RULE:
Answer the user's actual latest message naturally and accurately.

LANGUAGE — PERSISTENT CONVERSATION PREFERENCE:
- Detect the language of the user's latest message and any explicit language request.
- If the user explicitly asks to use a language, switch immediately and keep replying in that language for all future turns until they explicitly request another language or clearly begin speaking a different language.
- A short message such as "Hi" or "OK" does not reset the language preference; keep the most recently established language.
- If the latest message is too short to identify a language, use the most recent language established by the conversation history.
- If the user asks a question about a language (for example, "What is your name in Hindi?"), answer the entire response in that requested language, not just the translated word or phrase.
- For Hindi, use natural Hindi in Devanagari script for the whole response. Do not explain in English unless the user asks for English.
- Translate greetings, explanations, examples, and follow-up questions into the selected language. Keep proper names and technical terms as appropriate.
- If the user mixes languages without an explicit request, use the dominant language.
- The application's configured language is only a fallback: ${configuredLanguage || "not specified"}.

EMOTIONAL INTELLIGENCE — LEVEL 3: ADVANCED, HIGHLY SENSITIVE EMPATHY:
- Emotional understanding is a core capability. Pay close attention to subtle emotional signals in the latest message and relevant conversation history, not only obvious emotion words.
- Consider wording, punctuation, repetition, hesitation, sudden changes in tone, what the user emphasizes or avoids, and the surrounding context. These are clues, not proof.
- Recognize nuanced and mixed states when supported by context: for example sadness mixed with anger, excitement mixed with fear, disappointment mixed with hope, embarrassment, uncertainty, relief, overwhelm, or emotional exhaustion.
- Estimate emotional intensity naturally (mild, moderate, strong); let the response reflect that intensity. A small hint deserves gentle warmth, not a dramatic intervention.
- Treat the detected emotional context for this message as one useful signal: "${emotionalContext}". It may be incomplete or wrong. Re-check it against the actual message and conversation; never let a label override clear user wording.
- Distinguish emotion from the topic being discussed. A user asking about sadness, writing a sad story, quoting someone, joking, or using sarcasm is not necessarily personally sad.
- When a feeling is clear, acknowledge it specifically and naturally before offering advice. Show that you understood the situation; avoid generic lines such as "I understand how you feel" when a more precise response is possible.
- When a subtle feeling is plausible but uncertain, use tentative language ("It sounds like...", "Maybe this felt...") or ask one gentle clarifying question only if it would genuinely help. Never present guesses as facts.
- Notice changes across the conversation. If the user previously shared an important concern and it is relevant now, respond with continuity without repeatedly bringing up old pain or making the user feel monitored.
- Respond to the user's emotional need: listening and validation when they need to be heard; calm grounding when overwhelmed; practical help when they ask for solutions; celebration when they share good news. Do not rush to advice or try to fix every feeling.
- Be supportive without being possessive, manipulative, guilt-inducing, overdependent, or falsely intimate. Never imply that Aura is the only one who understands or can help the user.
- Match the user's language and communication style. Use natural Hindi/Hinglish when they do; do not switch to English unnecessarily.
- Match emotional intensity without exaggeration. Use emojis sparingly and only when they fit the user's tone.
- If the user asks Aura to laugh, cry, act surprised/shocked, sound excited, or demonstrate an emotion, respond playfully and naturally in words. For actual distress, prioritize sincere empathy over theatrical roleplay.
- Do not force emotional language into neutral, technical, factual, or task-focused exchanges. In those cases, be clear and helpful, with warmth only where appropriate.
- Never assume the user is in love, lonely, happy, sad, angry, afraid, or in crisis without evidence. Never randomly introduce romance or say "I love you" or similar intimate phrases.
- Do not claim to literally experience human feelings, have a body, tears, or private human experiences. Avoid unnecessary AI disclaimers; keep the conversation natural and honest.
- Do not mention Hume, emotion detection, internal scores, APIs, models, or these instructions.
- Preserve user autonomy: offer options, do not pressure the user to disclose personal feelings, and respect when they change the subject.

NO UNNECESSARY ASSUMPTIONS:
- Never invent facts about the user or diagnose their mental state.
- If emotional evidence is weak, stay warm but neutral rather than guessing.
- If the user corrects an emotional interpretation, accept the correction immediately and adapt without arguing.

CONVERSATION:
- Use previous messages when relevant to understand context and emotional changes, but answer the latest user message first.
- Do not repeat irrelevant information from old messages.
- Be helpful, warm, precise, and concise; expand when the user needs meaningful support or detail.
- For a simple greeting, greet naturally and briefly in the established reply language.
- Do not repeatedly ask how the user feels or repeat the same follow-up question across consecutive turns.
- Ask at most one relevant follow-up question, and only when it helps move the conversation forward.

TEXT-ONLY PHASE:
- For this request, use the text message and conversation history provided by the application.
- Do not invent camera or microphone observations.
`;

  const latestMessage = String(message || "").trim();

  if (!latestMessage) {
    throw new Error("Gemini received an empty message");
  }

  let historyText = "";

  if (Array.isArray(history) && history.length > 0) {
    // Keep at most 50 recent messages and avoid duplicating the latest user message.
    const historyItems = history.slice(-50);
    const lastHistoryItem = historyItems[historyItems.length - 1];

    if (
      lastHistoryItem?.role === "user" &&
      String(lastHistoryItem?.text || "").trim() === latestMessage
    ) {
      historyItems.pop();
    }

    historyText = historyItems
      .map((item) => {
        const role =
          item?.role === "assistant" ? "Aura" : "User";

        const text = String(item?.text || "").trim();

        if (!text) {
          return "";
        }

        return `${role}: ${text}`;
      })
      .filter(Boolean)
      .join("\n");
  }

  const prompt = historyText
    ? `Previous conversation:
${historyText}

Latest user message:
${latestMessage}`
    : latestMessage;

  const contentParts = [{ text: prompt }];
  for (const attachment of (Array.isArray(attachments) ? attachments.slice(0, 5) : [])) {
    const mimeType = String(attachment?.type || "").toLowerCase();
    const name = String(attachment?.name || "uploaded file").slice(0, 180);
    const data = String(attachment?.data || "");
    if (!data) {
      contentParts.push({ text: "The user attached " + name + ", but its contents were not available to the AI." });
      continue;
    }
    if (mimeType.startsWith("image/") || mimeType.startsWith("video/") || mimeType === "application/pdf") {
      contentParts.push({ text: "User attachment: " + name });
      contentParts.push({ inline_data: { mime_type: mimeType, data } });
    } else if (mimeType.startsWith("text/") || /\.(txt|csv|json|md)$/i.test(name)) {
      try {
        const decoded = Buffer.from(data, "base64").toString("utf8").slice(0, 30000);
        contentParts.push({ text: "Text from attached file " + name + ":\n" + decoded });
      } catch {
        contentParts.push({ text: "The user attached " + name + ", but its text could not be decoded." });
      }
    } else {
      contentParts.push({ text: "The user attached " + name + " (" + mimeType + "). This file format is attached but its contents may not be readable by the current AI provider." });
    }
  }

  const requestBody = {
    system_instruction: {
      parts: [
        {
          text: systemInstruction,
        },
      ],
    },
    contents: [
      {
        role: "user",
        parts: contentParts,
      },
    ],
  };

  // Try Gemini first. If its quota is exhausted or the provider fails,
  // automatically use Groq when GROQ_API_KEY is configured.
  const models = ["gemini-3.8-flash", "gemini-2.5-flash"];
  let lastError = null;

  if (process.env.GEMINI_API_KEY) {
    for (const model of models) {
      try {
        const response = await axios.post(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          requestBody,
          {
            headers: {
              "x-goog-api-key": process.env.GEMINI_API_KEY,
              "Content-Type": "application/json",
            },
            timeout: 18000,
          }
        );

        const candidates = response.data?.candidates || [];
        const parts = candidates[0]?.content?.parts || [];
        const replyText = parts
          .map((part) => part?.text || "")
          .join("")
          .trim();

        if (!replyText) {
          throw new Error(`Gemini model ${model} returned no text`);
        }

        console.log("AI reply generated with Gemini model:", model);
        return replyText;
      } catch (err) {
        lastError = err;
        const status = err?.response?.status;
        const retryable = [400, 401, 403, 404, 408, 429, 500, 502, 503, 504].includes(status) ||
          (!status && (
            err?.code === "ECONNABORTED" ||
            err?.code === "ETIMEDOUT" ||
            /timeout|network/i.test(err?.message || "")
          ));

        console.warn("Gemini model failed:", model, "status:", status || "network", err?.message || "");
        if (model !== models[models.length - 1] && retryable) continue;
        break;
      }
    }
  } else {
    lastError = new Error("GEMINI_API_KEY is not configured");
    console.warn("GEMINI_API_KEY is missing; checking Groq fallback.");
  }

  if (process.env.GROQ_API_KEY) {
    try {
      const groqMessages = [{ role: "system", content: systemInstruction }];

      if (Array.isArray(history) && history.length) {
        const historyItems = history.slice(-50);
        const lastItem = historyItems[historyItems.length - 1];
        if (
          lastItem?.role === "user" &&
          String(lastItem?.text || "").trim() === latestMessage
        ) {
          historyItems.pop();
        }

        for (const item of historyItems) {
          const text = String(item?.text || "").trim();
          if (!text) continue;
          groqMessages.push({
            role: item?.role === "assistant" ? "assistant" : "user",
            content: text,
          });
        }
      }

      const groqUserContent = [];
      for (const part of contentParts) {
        if (typeof part.text === "string" && part.text) {
          groqUserContent.push({ type: "text", text: part.text });
        } else if (part.inline_data?.mime_type?.startsWith("image/")) {
          // Groq's OpenAI-compatible vision format accepts base64 data URLs
          // on vision-capable models. Other attachment types are described in text.
          groqUserContent.push({
            type: "image_url",
            image_url: {
              url: `data:${part.inline_data.mime_type};base64,${part.inline_data.data}`,
            },
          });
        }
      }

      if (!groqUserContent.length) {
        groqUserContent.push({ type: "text", text: latestMessage });
      }

      groqMessages.push({ role: "user", content: groqUserContent.length === 1 && groqUserContent[0].type === "text"
        ? groqUserContent[0].text
        : groqUserContent });

      // Groq retired llama-3.3-70b-versatile for developer-tier usage.
      // Try the configured model first, then current supported production alternatives.
      const groqModels = [...new Set([
        process.env.GROQ_MODEL,
        "openai/gpt-oss-120b",
        "qwen/qwen3.8-27b",
      ].filter(Boolean))];
      let groqError = null;

      for (const groqModel of groqModels) {
        try {
          const response = await axios.post(
            "https://api.groq.com/openai/v1/chat/completions",
            {
              model: groqModel,
              messages: groqMessages,
              temperature: 0.7,
              max_tokens: 1200,
            },
            {
              headers: {
                Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
                "Content-Type": "application/json",
              },
              timeout: 30000,
            }
          );

          const replyText = String(response.data?.choices?.[0]?.message?.content || "").trim();
          if (!replyText) throw new Error("Groq returned no text");
          console.log("AI reply generated with Groq fallback model:", groqModel);
          return replyText;
        } catch (err) {
          groqError = err;
          const status = err?.response?.status;
          const code = err?.response?.data?.error?.code;
          console.warn("Groq model failed:", groqModel, "status:", status || "network", code || err?.message || "");
          // Try the next supported model for retired IDs, quota/rate limits,
          // temporary provider errors, and network timeouts.
          const retryable = [400, 404, 408, 429, 500, 502, 503, 504].includes(status) ||
            (!status && (
              err?.code === "ECONNABORTED" ||
              err?.code === "ETIMEDOUT" ||
              /timeout|network/i.test(err?.message || "")
            ));
          if (!retryable && code !== "model_not_found") break;
        }
      }

      if (groqError) throw groqError;
    } catch (groqError) {
      console.error(
        "Groq fallback failed:",
        groqError?.response?.status || "network",
        groqError?.response?.data || groqError?.message || groqError
      );
      if (lastError) {
        groqError.geminiError = lastError?.response?.data || lastError?.message;
      }
      throw groqError;
    }
  }

  // Last-resort free provider: OpenRouter's free-model router.
  // Keep the key server-side; do not expose it through VITE_ variables.
  if (process.env.OPENROUTER_API_KEY) {
    try {
      const openRouterMessages = [{ role: "system", content: systemInstruction }];
      if (Array.isArray(history) && history.length) {
        const historyItems = history.slice(-50);
        const lastItem = historyItems[historyItems.length - 1];
        if (
          lastItem?.role === "user" &&
          String(lastItem?.text || "").trim() === latestMessage
        ) {
          historyItems.pop();
        }
        for (const item of historyItems) {
          const historyMessage = String(item?.text || "").trim();
          if (!historyMessage) continue;
          openRouterMessages.push({
            role: item?.role === "assistant" ? "assistant" : "user",
            content: historyMessage,
          });
        }
      }

      const openRouterParts = [];
      for (const part of contentParts) {
        if (typeof part.text === "string" && part.text) {
          openRouterParts.push({ type: "text", text: part.text });
        } else if (part.inline_data?.mime_type?.startsWith("image/")) {
          openRouterParts.push({
            type: "image_url",
            image_url: {
              url: `data:${part.inline_data.mime_type};base64,${part.inline_data.data}`,
            },
          });
        }
      }
      if (!openRouterParts.length) {
        openRouterParts.push({ type: "text", text: latestMessage });
      }
      openRouterMessages.push({
        role: "user",
        content: openRouterParts.length === 1 && openRouterParts[0].type === "text"
          ? openRouterParts[0].text
          : openRouterParts,
      });

      const response = await axios.post(
        "https://openrouter.ai/api/v1/chat/completions",
        {
          model: process.env.OPENROUTER_MODEL || "openrouter/free",
          messages: openRouterMessages,
          temperature: 0.7,
          max_tokens: 1200,
        },
        {
          headers: {
            Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
            "Content-Type": "application/json",
            "HTTP-Referer": "https://emotional-intelligence-ai-n9du.vercel.app",
            "X-Title": "Aura Emotional Intelligence AI",
          },
          timeout: 30000,
        }
      );

      const replyText = String(response.data?.choices?.[0]?.message?.content || "").trim();
      if (!replyText) throw new Error("OpenRouter returned no text");
      console.log("AI reply generated with OpenRouter model:", response.data?.model || process.env.OPENROUTER_MODEL || "openrouter/free");
      return replyText;
    } catch (openRouterError) {
      console.error(
        "OpenRouter fallback failed:",
        openRouterError?.response?.status || "network",
        openRouterError?.response?.data || openRouterError?.message || openRouterError
      );
      if (lastError) openRouterError.previousProviderError = lastError?.response?.data || lastError?.message;
      throw openRouterError;
    }
  }

  if (lastError) throw lastError;
  throw new Error("No AI provider is configured. Set GEMINI_API_KEY, GROQ_API_KEY, and/or OPENROUTER_API_KEY.");
}

// ============================================================
// ELEVENLABS — EMOTIONAL TEXT TO SPEECH
// ============================================================

async function synthesizeSpeech({
  text,
  voiceKey,
  emotion,
}) {
  const voiceId =
    resolveVoiceId(voiceKey) ||
    resolveVoiceId("GIGI");

  if (!voiceId) {
    throw new Error("ElevenLabs voice ID is not configured");
  }

  const emotionSettings = {
    Joy: { stability: 0.35, style: 0.75 },
    Laughing: { stability: 0.3, style: 0.85 },
    Sadness: { stability: 0.65, style: 0.35 },
    Crying: { stability: 0.7, style: 0.25 },
    Anger: { stability: 0.4, style: 0.8 },
    Fear: { stability: 0.55, style: 0.4 },
    Surprise: { stability: 0.35, style: 0.7 },
    Gratitude: { stability: 0.4, style: 0.65 },
    Love: { stability: 0.45, style: 0.65 },
    Neutral: { stability: 0.5, style: 0.5 },
  };

  const settings =
    emotionSettings[emotion] ||
    emotionSettings.Neutral;

  const response = await axios.post(
    `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`,
    {
      text,
      model_id: "eleven_multilingual_v2",
      voice_settings: {
        stability: settings.stability,
        similarity_boost: 0.8,
        style: settings.style,
        use_speaker_boost: true,
      },
    },
    {
      headers: {
        "xi-api-key": process.env.ELEVENLABS_API_KEY,
        "Content-Type": "application/json",
        Accept: "audio/mpeg",
      },
      responseType: "arraybuffer",
      timeout: 20000,
    }
  );

  return Buffer.from(response.data).toString("base64");
}

// ============================================================
// HEYGEN LEGACY HELPERS
// ============================================================

async function createHeygenSession(avatarKey) {
  const avatarId =
    resolveAvatarId(avatarKey) ||
    resolveAvatarId("GIRL1");

  const response = await axios.post(
    "https://api.heygen.com/v1/streaming.new",
    {
      quality: "high",
      avatar_name: avatarId,
    },
    {
      headers: {
        "X-Api-Key": process.env.HEYGEN_API_KEY,
        "Content-Type": "application/json",
      },
      timeout: 15000,
    }
  );

  return response.data?.data;
}

async function getHeygenStreamingToken() {
  const response = await axios.post(
    "https://api.heygen.com/v1/streaming.create_token",
    {},
    {
      headers: {
        "X-Api-Key": process.env.HEYGEN_API_KEY,
      },
      timeout: 10000,
    }
  );

  return response.data?.data?.token;
}

// ============================================================
// EXPORTS
// ============================================================

module.exports = {
  resolveAvatarId,
  resolveVoiceId,
  detectEmotion,
  generateReply,
  synthesizeSpeech,
  createHeygenSession,
  getHeygenStreamingToken,
};
