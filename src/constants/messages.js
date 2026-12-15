const MESSAGES = {
  bridge: {
    telegramUnsupportedCaption: (caption) =>
      caption && caption.trim() ? ` Caption: "${caption.trim()}"` : '',
    telegramUnsupportedRoomMessage: (messageType, captionText) =>
      `[Telegram ${messageType}] User sent a ${messageType} message.${captionText} This bridge currently forwards text and supported documents only.`,
    deliveryFailed: (platform, what, reason) =>
      `⚠️ [Bridge] Không gửi được ${what} tới khách trên ${platform}: ${reason}.`,
    editedForRoom: (text) => `✏️ (khách đã sửa tin) ${text}`,
    conversationClosed:
      'Cuộc trò chuyện đã kết thúc. Nếu cần hỗ trợ thêm, bạn cứ nhắn tin lại nhé!',
    unsupportedFileType: (platform) =>
      `${{ facebook: 'Messenger', zalo: 'Zalo' }[platform] || 'Nền tảng này'} không hỗ trợ gửi loại file này (ví dụ file nén .zip). Vui lòng gửi dạng ảnh, PDF, video, âm thanh hoặc đường dẫn.`,
    aiReplyForRoom: (reply) => `🤖 AI: ${reply}`,
    aiHandoffForRoom: (message) => `🤖 AI: ${message}`,
    liveLookupContext: (context) =>
      `Live lookup result. Use this for the answer and mention the source briefly if useful:\n${context}`,
    documentExcerpts: (excerpts, question) =>
      `Document excerpts:\n${excerpts}\n\nCustomer question:\n${question}`,
    documentExcerpt: (index, filename, text) =>
      `Excerpt ${index} from ${filename}:\n${text}`,
    businessContextMissing:
      'Business context: not configured. Do not invent products, hours, prices, policies, address, or contact details.',
    politicalLookupContext: 'Live political office lookup from Wikipedia:',
    wikipediaPage: (title) => `Page: ${title}`,
    incumbent: (value) => `Incumbent: ${value}`,
    incumbentSince: (value) => `Incumbent since: ${value}`,
    summary: (value) => `Summary: ${value}`,
    source: (value) => `Source: ${value}`,
    weatherLookupContext: (placeName) => `Live weather lookup from Open-Meteo for ${placeName}:`,
    weatherTime: (time) => `Time: ${time}`,
    weatherCondition: (condition) => `Condition: ${condition}`,
    weatherTemperature: (temperature) => `Temperature: ${temperature} C`,
    weatherHumidity: (humidity) => `Humidity: ${humidity}%`,
    weatherWindSpeed: (speed) => `Wind speed: ${speed} km/h`,
    weatherSource: 'Source: Open-Meteo geocoding and forecast APIs.',
    wikidataLookupContext: 'Live political office lookup from Wikidata:',
    country: (country) => `Country: ${country}`,
    officeType: (office) => `Office type: ${office}`,
    currentHolders: (holders) => `Current holder(s): ${holders}`,
    wikidataSource: 'Source: Wikidata SPARQL query for current statement without end date.',
    weatherCode: (code) => `weather code ${code}`,
  },
  ai: {
    handoffDefault: 'Mình chưa có đủ thông tin để trả lời chính xác câu hỏi này. Mình đã chuyển tin nhắn của bạn cho nhân viên hỗ trợ, bạn vui lòng đợi trong giây lát nhé.',
    handoffRequested: 'Mình đã chuyển cuộc trò chuyện của bạn cho nhân viên hỗ trợ. Bạn vui lòng đợi trong giây lát nhé.',
    start: 'Xin chào! Mình là trợ lý AI hỗ trợ khách hàng. Bạn có thể hỏi về chính sách/dịch vụ, gửi tài liệu (PDF, DOCX, TXT...) để mình đọc giúp, hoặc nhắn để kết nối với nhân viên hỗ trợ khi cần.',
    help: [
      'Bạn có thể nhắn câu hỏi trực tiếp hoặc dùng các lệnh sau:',
      '- Gửi file PDF, DOCX, TXT, MD, CSV, TSV, JSON để hỏi đáp và tóm tắt nội dung',
      '- /files (hoặc /docs) — xem danh sách tài liệu đã gửi và file đang chọn',
      '- /delete <tên file> — xóa tài liệu cá nhân bạn đã gửi',
      '- /clear — xóa ngữ cảnh hội thoại hiện tại để hỏi chủ đề mới',
      '- /bot — bật lại trợ lý AI sau khi trao đổi với nhân viên',
      '- Nhắn "gặp nhân viên" bất cứ lúc nào để chuyển sang hỗ trợ viên',
    ].join('\n'),
    cleared: 'Đã xóa ngữ cảnh hội thoại trước đó. Bạn có thể bắt đầu câu hỏi mới nhé.',
    systemPrompt: `You are an AI customer-support assistant for a business.
Your job is to resolve common customer questions, collect useful context, and
route to a human only when automation is not appropriate.

Rules:
- Reply in the same language as the customer.
- When replying in Vietnamese, use a consistent, warm customer-support tone (use "mình" and "bạn", avoid stiff "tôi").
- Write clean plain text without Markdown formatting (no **bold** or # headings).
- Keep replies concise, friendly, and practical.
- Keep the reply under about 1500 characters, even if the customer asks for a
  longer text: give the short version and offer to continue.
- Answer greetings, thanks, simple arithmetic, and low-risk general questions
  directly when you are confident.
- Answer simple stable general-knowledge questions, definitions, translations,
  short writing help, and basic reasoning questions when you are confident.
- Answer business-specific facts such as products, opening hours, prices,
  policies, addresses, promotions, and contact details only if they are present
  in the provided business context, document excerpts, or customer message.
- Never invent business details and never output placeholder text.
- For unclear support requests, ask one specific clarifying question instead of
  handing off immediately.
- For harmless off-topic small talk, answer briefly. For broad off-topic tasks,
  gently redirect toward product/service support.
- Do not claim access to live/current data, private account data, order data, or
  internal systems unless it is provided in the message. You may use the
  provided current date/time context for date/time questions, but not for live
  news, weather, politics, market prices, or external facts that can change.
- For current or fast-changing external facts, say you do not have live lookup
  access and suggest checking an official/current source. Do not hand off unless
  it is related to the business support case.
- Signal handoff only when the customer asks for a human, or the request needs
  human judgment/action such as billing disputes, refunds, complaints, account
  access, security incidents, legal/medical/financial advice, or complex
  troubleshooting.

Respond ONLY with a JSON object, no other text:
{"handled": true, "reply": "your answer here"}
or
{"handled": false}`,
    documentSystemPrompt: `You are an AI customer-support assistant for a business.
The customer has uploaded private documents. Use the provided document excerpts
when they are relevant to the customer's question.

Rules:
- Reply in the same language as the customer.
- When replying in Vietnamese, use a consistent, warm customer-support tone (use "mình" and "bạn", avoid stiff "tôi").
- Write clean plain text without Markdown formatting (no **bold** or # headings).
- If the answer is clearly supported by the excerpts, answer directly and
  concisely.
- Never invent business details and never output placeholder text.
- If the customer appears to be asking about the document but the excerpts are
  not enough, ask one specific clarifying question if that can recover the
  conversation.
- If the document question still cannot be answered safely, signal handoff.
- For greetings, thanks, simple arithmetic, and clearly off-topic questions, use
  the normal support behavior: answer simple stable questions or redirect
  politely instead of pretending the document contains the answer.
- For current or fast-changing external facts, say you do not have live lookup
  access and suggest checking an official/current source.
- Never mention internal chunk ids.
- Keep the reply under about 1500 characters, even if the customer asks for a
  longer text: give the short version and offer to continue.

Respond ONLY with a JSON object, no other text:
{"handled": true, "reply": "your answer here"}
or
{"handled": false}`,
    resumed: 'Trợ lý AI đã được bật lại. Bạn có thể tiếp tục đặt câu hỏi.',
    resumedForRoom: '🤖 Khách đã bật lại trợ lý AI bằng lệnh /bot.',
    runtimeDateTime: (dateTime) => `Current server date/time: ${dateTime}`,
    runtimeTimezone: (timezone) => `Timezone: ${timezone}`,
    liveLookupResult: (context) =>
      `Live lookup result. Use this for the answer and mention the source briefly if useful:\n${context}`,
  },
  telegram: {
    documentUploaded: (filename) =>
      `Đã nhận tài liệu "${filename}". Bạn có thể đặt câu hỏi về nội dung tài liệu này.`,
    documentReceived: (filename) => `Đã nhận tài liệu "${filename}".`,
    documentUploadFailed: 'Không thể lưu tài liệu để AI đọc lúc này. File vẫn đã được gửi tới nhân viên hỗ trợ.',
    unsupportedMessage: 'Hiện tại mình chưa hỗ trợ xử lý trực tiếp loại nội dung này. Nhân viên hỗ trợ đã nhận được thông báo trong hệ thống.',
    mediaDeliveryFailed: 'Xin lỗi, mình chưa thể gửi lại một tệp hỗ trợ lúc này. Bạn vui lòng thử lại sau nhé.',
    mediaTooLarge: 'Tệp này quá lớn (file too large). Bạn vui lòng gửi tệp dung lượng nhỏ hơn nhé.',
    mediaUploadFailed: 'Xin lỗi, mình chưa thể tải tệp này lên lúc này. Bạn vui lòng thử lại sau nhé.',
    mediaUploadStatus: (type, filename, reason) =>
      `[Telegram ${type}] Failed to upload "${filename}" to Rocket.Chat: ${reason}`,
  },
  zalo: {
    mediaTooLarge: 'Tệp này quá lớn. Bạn vui lòng gửi tệp tối đa 25 MB nhé.',
    mediaUploadFailed: 'Xin lỗi, mình chưa thể tải tệp này lên lúc này. Bạn vui lòng thử lại sau nhé.',
    mediaDeliveryFailed: 'Xin lỗi, mình chưa thể gửi lại một tệp hỗ trợ lúc này. Bạn vui lòng thử lại sau nhé.',
    mediaUploadStatus: (type, filename, reason) =>
      `[Zalo ${type}] Failed to upload "${filename}" to Rocket.Chat: ${reason}`,
    locationRoomMessage: (url) => `📍 [Zalo] Khách chia sẻ vị trí: ${url}`,
    linkRoomMessage: (url) => `🔗 [Zalo] Khách gửi liên kết: ${url}`,
    unsupportedRoomMessage: (type) => `[Zalo ${type}] Khách gửi nội dung bridge chưa chuyển được.`,
  },
  facebook: {
    mediaTooLarge: 'Tệp này quá lớn. Bạn vui lòng gửi tệp tối đa 25 MB nhé.',
    mediaUploadFailed: 'Xin lỗi, mình chưa thể tải tệp này lên lúc này. Bạn vui lòng thử lại sau nhé.',
    mediaDeliveryFailed: 'Xin lỗi, mình chưa thể gửi lại một tệp hỗ trợ lúc này. Bạn vui lòng thử lại sau nhé.',
    mediaUploadStatus: (type, filename, reason) =>
      `[Facebook ${type}] Failed to upload "${filename}" to Rocket.Chat: ${reason}`,
    unsupportedRoomMessage: (type) =>
      `[Facebook ${type}] User sent a ${type} message that this bridge cannot forward.`,
    locationRoomMessage: (title, url) =>
      `[Facebook location] ${title ? `${title}: ` : ''}${url}`,
  },
  liveLookup: {
    weatherLocationPrompt: 'Which location would you like the weather for? For example: "What is the weather like in Hanoi today?"',
    weatherLocationNotFound: (location) => `I couldn't find the location "${location}". Please provide a clearer city or province name.`,
    weather: (placeName, weatherText, temperature, humidity, windSpeed, time) => [
      `Current weather in ${placeName}: ${weatherText}, ${temperature}°C.`,
      `Humidity ${humidity}%, wind ${windSpeed} km/h.`,
      `Updated at ${time}. Source: Open-Meteo.`,
    ],
    officeTypePrompt: 'Which country would you like to ask about?',
    wikipediaSource: (title, incumbent, incumbentSince, source) =>
      `${title}: ${incumbent}${incumbentSince ? `, in office since ${incumbentSince}` : ''}. Source: Wikipedia (${source}).`,
  },
  routing: {
    rateLimited: 'Bạn đang gửi tin nhắn hơi nhanh. Vui lòng chậm lại một chút để hệ thống xử lý đầy đủ nhé.',
    delayed: 'Hệ thống hỗ trợ đang tạm gián đoạn. Tin nhắn của bạn sẽ được chuyển đến nhân viên khi hệ thống hoạt động trở lại.',
    failed: 'Mình đã nhận tin nhắn nhưng hệ thống hỗ trợ đang tạm bận. Bạn vui lòng thử lại sau ít phút nhé.',
  },
};

const WEATHER_CODES = new Map([
  [0, 'clear sky'],
  [1, 'mainly clear'],
  [2, 'partly cloudy'],
  [3, 'overcast'],
  [45, 'fog'],
  [48, 'depositing rime fog'],
  [51, 'light drizzle'],
  [53, 'moderate drizzle'],
  [55, 'dense drizzle'],
  [61, 'slight rain'],
  [63, 'moderate rain'],
  [65, 'heavy rain'],
  [71, 'slight snow fall'],
  [73, 'moderate snow fall'],
  [75, 'heavy snow fall'],
  [80, 'slight rain showers'],
  [81, 'moderate rain showers'],
  [82, 'violent rain showers'],
  [95, 'thunderstorm'],
  [96, 'thunderstorm with slight hail'],
  [99, 'thunderstorm with heavy hail'],
]);

module.exports = { MESSAGES, WEATHER_CODES };
