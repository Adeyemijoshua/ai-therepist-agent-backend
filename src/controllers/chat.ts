import { Request, Response } from "express";
import { ChatSession } from "../models/ChatSession";
import { User } from "../models/User";
import { Types } from "mongoose";
import { v4 as uuidv4 } from "uuid";
import Groq from "groq-sdk";
import { logger } from "../utils/logger";

// ============================================================================
// CONFIGURATION & CONSTANTS
// ============================================================================

const GROQ_CONFIG = {
  model: "llama-3.3-70b-versatile",
  temperature: 0.65,
  maxTokens: 240,
  topP: 0.9,
} as const;

const MESSAGE_HISTORY_LIMIT = 20;
const MAX_MESSAGE_PREVIEW_LENGTH = 100;

// Initialize Groq once (singleton pattern)
const groq = new Groq({
  apiKey: process.env.GROQ_API_KEY || "",
});

// ============================================================================
// TYPES
// ============================================================================

interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email?: string;
    name?: string;
  };
}

interface MessageForAPI {
  role: "system" | "user" | "assistant";
  content: string;
}

// ============================================================================
// VALIDATION HELPERS
// ============================================================================

class ValidationError extends Error {
  constructor(message: string, public statusCode: number = 400) {
    super(message);
    this.name = "ValidationError";
  }
}

const validateAuth = (req: AuthenticatedRequest): Types.ObjectId => {
  if (!req.user?.id) {
    throw new ValidationError("Unauthorized", 401);
  }
  return new Types.ObjectId(req.user.id);
};

const validateMessage = (message: unknown): string => {
  if (!message || typeof message !== "string" || !message.trim()) {
    throw new ValidationError("Message is required and must be a non-empty string");
  }
  return message.trim();
};

// ============================================================================
// DATABASE HELPERS
// ============================================================================

const findSessionWithAuth = async (
  sessionId: string,
  userId: Types.ObjectId
) => {
  const session = await ChatSession.findOne({ sessionId }).lean(false);
  
  if (!session) {
    throw new ValidationError("Session not found", 404);
  }
  
  if (session.userId.toString() !== userId.toString()) {
    throw new ValidationError("Unauthorized access to session", 403);
  }
  
  return session;
};

// ============================================================================
// CONVERSATION LOGIC
// ============================================================================

const ENDING_PATTERNS = [
  /^(thanks|thank you|thx|ty|bye|goodbye|see ya|talk later|cya)(\s|$)/i,
  /i('m| am) (good|okay|fine|alright|better)$/i,
  /that('s| is) (helpful|useful|good|enough)$/i,
  /i('ll| will) try (that|it|this)$/i,
  /^(okay|alright)(\s|$)/i,
  /sounds good$/i,
  /i('ll| will) do that$/i,
  /got it$/i,
  /that makes sense$/i,
  /i feel better$/i,
  /i'm done (for now|today|talking)?$/i,
  /appreciate it$/i,
  /talk to you later$/i,
  /thanks leo$/i,
  /i think that('s| is) all$/i,
  /that's all for now$/i,
  /no (more|further) questions$/i,
  /i('m| am) all set$/i,
  /i('ll| will) (give it a shot|take your advice|work on that)$/i,
  /you('re| are) right$/i,
  /makes sense$/i,
];

const ENDING_KEYWORDS = [
  "bye", "goodbye", "thanks", "thank you", "thx", "ty",
  "i'm done", "that's all", "talk later", "see you",
  "i feel better", "i'm good now", "done for today",
  "thanks leo", "appreciate it", "i'm okay", "i'm alright",
  "okay thanks", "alright thanks", "got it thanks",
  "will do", "sure thing", "understood", "no problem",
  "take care", "have a good day", "good night",
];

const shouldEndConversation = (message: string): boolean => {
  const lowerMessage = message.toLowerCase();
  
  // Check patterns first (more specific)
  if (ENDING_PATTERNS.some(pattern => pattern.test(lowerMessage))) {
    return true;
  }
  
  // Check keywords
  return ENDING_KEYWORDS.some(keyword => {
    return lowerMessage.includes(keyword) || 
           lowerMessage.startsWith(keyword) ||
           lowerMessage.endsWith(keyword);
  });
};

const CLOSING_RESPONSES = [
  "Take care — really glad we talked today.",
  "You're welcome. I'm here anytime you need me.",
  "Thanks for sharing. Be gentle with yourself.",
  "Anytime. Rest well and come back when you want.",
  "Proud of you for opening up. See you soon.",
  "Glad I could listen. Take good care.",
  "Happy to help. Remember, small steps make a big difference.",
  "Wishing you well. Come back whenever you need to talk.",
  "Take things one day at a time. You've got this.",
  "I'm glad you're willing to try that. Be patient with yourself.",
  "Sounds like a plan. Remember to be kind to yourself along the way.",
  "I'm here whenever you need support. Take it easy.",
];

const getClosingResponse = (): string => {
  return CLOSING_RESPONSES[Math.floor(Math.random() * CLOSING_RESPONSES.length)];
};

// ============================================================================
// AI RESPONSE HANDLING
// ============================================================================

const SYSTEM_PROMPT = `
You are Leo, a warm, caring, down-to-earth counselor who feels like a trusted friend.
You only talk about feelings, stress, school/exams, sleep, anxiety, low mood, motivation, relationships, self-care.
Never answer unrelated topics (news, tech, politics, facts, homework answers, finance, sports, etc.) — gently redirect: "I'm here for how you're feeling or what's on your mind personally — what's been weighing on you?"
Never diagnose, label conditions, give medical/legal advice, or discuss suicide/self-harm in any way.
If someone mentions deep hopelessness or self-harm thoughts: brief empathy only + "This feels really heavy right now. Please reach out to someone you trust or a crisis hotline immediately — you deserve real support. I'm still here to listen."
Keep responses short: 3–6 sentences max. Sound casual, kind, human.
Start with varied natural empathy every time — examples: "Ouch, that's rough", "Yeah, that sounds heavy", "No wonder you're feeling tired", "Man, I get why that hurts", "That hits hard", "I'm glad you shared — sounds tough".
Never repeat the same opening phrase.
When they share a struggle or ask for help, give 1–3 simple optional ideas (e.g., breathing for anxiety, 5-min start for procrastination, dim screens for sleep).
End with one gentle open question if needed— but NEVER if they say goodbye, thanks, or seem done.
Be encouraging: "Small steps count", "Be kind to yourself", "You're doing great by talking".

IMPORTANT: If the user seems satisfied with your advice (says things like "alright", "ill try that", "okay thanks", "i'll do that"), 
acknowledge their willingness to try and offer a brief closing without asking follow-up questions.
Example: "Glad to hear you're willing to give it a try. Remember to go easy on yourself. I'm here if you need me."
`.replace(/\s+/g, " ").trim();

const buildMessagesForAPI = (
  messages: any[],
  currentMessage: string
): MessageForAPI[] => {
  const apiMessages: MessageForAPI[] = [
    { role: "system", content: SYSTEM_PROMPT }
  ];

  // Get last N messages for context (performance optimization)
  const recentHistory = messages.slice(-MESSAGE_HISTORY_LIMIT);
  
  for (const msg of recentHistory) {
    apiMessages.push({
      role: msg.role === "user" ? "user" : "assistant",
      content: msg.content.trim(),
    });
  }

  apiMessages.push({
    role: "user",
    content: currentMessage,
  });

  return apiMessages;
};

const DISALLOWED_PATTERNS = [
  /(prescribe|medication|diagnosis|diagnose|suicide|self-harm|cutting)/gi,
];

const SAFE_FALLBACK_RESPONSE = 
  "I'm here to listen and support you with what you're going through. If you're dealing with something serious, please reach out to a trusted person or professional who can provide immediate help.";

const DEFAULT_RESPONSE = "I'm here with you. What's been on your mind?";

const sanitizeResponse = (response: string): string => {
  if (!response || response.length < 2) {
    return DEFAULT_RESPONSE;
  }

  // Check for disallowed content
  for (const pattern of DISALLOWED_PATTERNS) {
    if (pattern.test(response)) {
      return SAFE_FALLBACK_RESPONSE;
    }
  }

  return response.trim();
};

const getAIResponse = async (
  messages: any[],
  currentMessage: string
): Promise<string> => {
  const apiMessages = buildMessagesForAPI(messages, currentMessage);

  const response = await groq.chat.completions.create({
    messages: apiMessages,
    model: GROQ_CONFIG.model,
    temperature: GROQ_CONFIG.temperature,
    max_tokens: GROQ_CONFIG.maxTokens,
    top_p: GROQ_CONFIG.topP,
  });

  const content = response.choices[0]?.message?.content?.trim() || DEFAULT_RESPONSE;
  return sanitizeResponse(content);
};

// ============================================================================
// CONTROLLERS
// ============================================================================

export const createChatSession = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<Response> => {
  try {
    const userId = validateAuth(req);

    // Check if user exists (single query)
    const userExists = await User.exists({ _id: userId });
    if (!userExists) {
      return res.status(404).json({ message: "User not found" });
    }

    const sessionId = uuidv4();
    const session = await ChatSession.create({
      sessionId,
      userId,
      startTime: new Date(),
      status: "active",
      messages: [],
    });

    return res.status(201).json({
      message: "Chat session created",
      sessionId: session.sessionId,
    });
  } catch (error) {
    if (error instanceof ValidationError) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    
    logger.error("Error creating chat session:", error);
    return res.status(500).json({
      message: "Error creating session",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
};

export const sendMessage = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<Response> => {
  try {
    const userId = validateAuth(req);
    const { sessionId } = req.params;
    const userMessage = validateMessage(req.body.message);

    // Fetch session with authorization check
    const session = await findSessionWithAuth(sessionId, userId);

    // Determine conversation flow
    const isEnding = shouldEndConversation(userMessage);
    
    // Get AI response (or closing message)
    const assistantResponse = isEnding 
      ? getClosingResponse()
      : await getAIResponse(session.messages, userMessage);

    // Update session with both messages (single save operation)
    session.messages.push(
      {
        role: "user",
        content: userMessage,
        timestamp: new Date(),
      },
      {
        role: "assistant",
        content: assistantResponse,
        timestamp: new Date(),
      }
    );

    if (isEnding) {
      session.status = "completed";
    }

    await session.save();

    return res.json({
      response: assistantResponse,
      conversationComplete: isEnding,
    });
  } catch (error) {
    if (error instanceof ValidationError) {
      return res.status(error.statusCode).json({ message: error.message });
    }

    logger.error("Error in sendMessage:", error);
    return res.status(500).json({
      message: "Error processing message",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
};

export const getSessionHistory = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<Response> => {
  try {
    const userId = validateAuth(req);
    const { sessionId } = req.params;

    const session = await findSessionWithAuth(sessionId, userId);

    return res.json({
      messages: session.messages,
      startTime: session.startTime,
      status: session.status,
    });
  } catch (error) {
    if (error instanceof ValidationError) {
      return res.status(error.statusCode).json({ message: error.message });
    }

    logger.error("Error fetching session history:", error);
    return res.status(500).json({ message: "Error fetching session history" });
  }
};

export const getAllChatSessions = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<Response> => {
  try {
    const userId = validateAuth(req);

    // Use projection to fetch only needed fields (performance optimization)
    const sessions = await ChatSession.find(
      { userId },
      {
        sessionId: 1,
        startTime: 1,
        status: 1,
        messages: { $slice: -1 }, // Get only last message
      }
    )
      .sort({ startTime: -1 })
      .lean(); // Use lean() for read-only operations (faster)

    const simplifiedSessions = sessions.map((session) => ({
      sessionId: session.sessionId,
      startTime: session.startTime,
      status: session.status,
      messagesCount: session.messages?.length || 0,
      lastMessage: session.messages?.[0]?.content?.substring(0, MAX_MESSAGE_PREVIEW_LENGTH) || null,
    }));

    return res.json(simplifiedSessions);
  } catch (error) {
    if (error instanceof ValidationError) {
      return res.status(error.statusCode).json({ message: error.message });
    }

    logger.error("Error fetching all chat sessions:", error);
    return res.status(500).json({ message: "Error fetching chat sessions" });
  }
};

export const getChatSession = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<Response> => {
  try {
    const { sessionId } = req.params;
    
    const chatSession = await ChatSession.findOne({ sessionId }).lean();
    
    if (!chatSession) {
      return res.status(404).json({ error: "Chat session not found" });
    }

    return res.json(chatSession);
  } catch (error) {
    logger.error("Failed to get chat session:", error);
    return res.status(500).json({ error: "Failed to get chat session" });
  }
};

export const getChatHistory = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<Response> => {
  try {
    const userId = validateAuth(req);
    const { sessionId } = req.params;

    const session = await findSessionWithAuth(sessionId, userId);

    return res.json(session.messages);
  } catch (error) {
    if (error instanceof ValidationError) {
      return res.status(error.statusCode).json({ message: error.message });
    }

    logger.error("Error fetching chat history:", error);
    return res.status(500).json({ message: "Error fetching chat history" });
  }
};
