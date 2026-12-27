import { DEFAULT_TIMEZONE, LANGUAGES, type LanguageCode } from '../config.ts';
import type { TaskDetail } from '../types.ts';

export const NUDGE_SCRIPT_MAX_CHARS = 500;

interface NudgeTemplate {
  locale: string;
  template: string;
  amountLabel: string;
  soon: string;
}

const TEMPLATES: Record<LanguageCode, NudgeTemplate> = {
  'en-IN': {
    locale: 'en-IN',
    template:
      'Quick nudge: "{title}" is due {due}. Start with a 2-minute step: {starter}. Open Kal Ka Kaam when you are ready.',
    amountLabel: 'Amount',
    soon: 'soon',
  },
  'hi-IN': {
    locale: 'hi-IN',
    template:
      'छोटा रिमाइंडर: "{title}" की समय-सीमा {due} है। 2 मिनट के पहले कदम से शुरू करें: {starter}। तैयार हों तो Kal Ka Kaam खोलें।',
    amountLabel: 'राशि',
    soon: 'जल्द',
  },
  'bn-IN': {
    locale: 'bn-IN',
    template:
      'ছোট্ট রিমাইন্ডার: "{title}"-এর সময়সীমা {due}। ২ মিনিটের প্রথম ধাপ দিয়ে শুরু করুন: {starter}। প্রস্তুত হলে Kal Ka Kaam খুলুন।',
    amountLabel: 'টাকা',
    soon: 'শীঘ্রই',
  },
  'ta-IN': {
    locale: 'ta-IN',
    template:
      'சிறிய நினைவூட்டல்: "{title}"-இன் கடைசி நேரம் {due}. 2 நிமிட முதல் படியுடன் தொடங்குங்கள்: {starter}. தயாராக இருந்தால் Kal Ka Kaam-ஐத் திறக்கவும்.',
    amountLabel: 'தொகை',
    soon: 'விரைவில்',
  },
  'te-IN': {
    locale: 'te-IN',
    template:
      'చిన్న రిమైండర్: "{title}" గడువు {due}. 2 నిమిషాల మొదటి అడుగుతో ప్రారంభించండి: {starter}. సిద్ధమైతే Kal Ka Kaam తెరవండి.',
    amountLabel: 'మొత్తం',
    soon: 'త్వరలో',
  },
  'gu-IN': {
    locale: 'gu-IN',
    template:
      'નાનું રિમાઇન્ડર: "{title}" ની સમયમર્યાદા {due} છે. 2 મિનિટના પહેલા પગલાથી શરૂ કરો: {starter}. તૈયાર હોવ ત્યારે Kal Ka Kaam ખોલો.',
    amountLabel: 'રકમ',
    soon: 'ટૂંક સમયમાં',
  },
  'kn-IN': {
    locale: 'kn-IN',
    template:
      'ಚಿಕ್ಕ ಜ್ಞಾಪನೆ: "{title}" ಗಡುವು {due}. 2 ನಿಮಿಷದ ಮೊದಲ ಹೆಜ್ಜೆಯಿಂದ ಪ್ರಾರಂಭಿಸಿ: {starter}. ಸಿದ್ಧರಾದಾಗ Kal Ka Kaam ತೆರೆಯಿರಿ.',
    amountLabel: 'ಮೊತ್ತ',
    soon: 'ಶೀಘ್ರದಲ್ಲಿ',
  },
  'ml-IN': {
    locale: 'ml-IN',
    template:
      'ചെറിയ ഓർമ്മപ്പെടുത്തൽ: "{title}"-ന്റെ അവസാന സമയം {due}. 2 മിനിറ്റിലെ ആദ്യ ചുവടിൽ തുടങ്ങൂ: {starter}. തയ്യാറാകുമ്പോൾ Kal Ka Kaam തുറക്കൂ.',
    amountLabel: 'തുക',
    soon: 'ഉടൻ',
  },
  'mr-IN': {
    locale: 'mr-IN',
    template:
      'छोटी आठवण: "{title}" ची मुदत {due} आहे. 2 मिनिटांच्या पहिल्या पायरीने सुरुवात करा: {starter}. तयार असाल तेव्हा Kal Ka Kaam उघडा.',
    amountLabel: 'रक्कम',
    soon: 'लवकरच',
  },
  'pa-IN': {
    locale: 'pa-IN',
    template:
      'ਛੋਟਾ ਰਿਮਾਈਂਡਰ: "{title}" ਦੀ ਆਖਰੀ ਮਿਤੀ {due} ਹੈ। 2 ਮਿੰਟ ਦੇ ਪਹਿਲੇ ਕਦਮ ਨਾਲ ਸ਼ੁਰੂ ਕਰੋ: {starter}। ਤਿਆਰ ਹੋਵੋ ਤਾਂ Kal Ka Kaam ਖੋਲ੍ਹੋ।',
    amountLabel: 'ਰਕਮ',
    soon: 'ਜਲਦੀ',
  },
  'od-IN': {
    locale: 'or-IN',
    template:
      'ଛୋଟ ମନେପକାଇବା: "{title}" ର ସମୟସୀମା {due}। 2 ମିନିଟର ପ୍ରଥମ ପାଦରୁ ଆରମ୍ଭ କରନ୍ତୁ: {starter}। ପ୍ରସ୍ତୁତ ହେଲେ Kal Ka Kaam ଖୋଲନ୍ତୁ।',
    amountLabel: 'ରାଶି',
    soon: 'ଶୀଘ୍ର',
  },
};

export function resolveNudgeLanguage(language: string | null | undefined): LanguageCode {
  if (language && (LANGUAGES as readonly string[]).includes(language)) {
    return language as LanguageCode;
  }
  return 'en-IN';
}

function formatDue(deadlineIso: string | null | undefined, template: NudgeTemplate): string {
  if (!deadlineIso) return template.soon;
  const date = new Date(deadlineIso);
  if (Number.isNaN(date.getTime())) return template.soon;
  try {
    return new Intl.DateTimeFormat(template.locale, {
      timeZone: DEFAULT_TIMEZONE,
      day: 'numeric',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
    }).format(date);
  } catch {
    return template.soon;
  }
}

function formatAmount(amountRupees: number): string {
  const rounded = Math.round(amountRupees * 100) / 100;
  return `₹${rounded.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

function truncateChars(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  return `${chars.slice(0, Math.max(0, max - 1)).join('').trimEnd()}…`;
}

/**
 * Build a short, factual nudge script from a task using a per-language
 * template (no free-form LLM generation). Always <= 500 characters.
 */
export function buildNudgeScript(
  detail: Pick<TaskDetail, 'task' | 'steps'>,
  language: string | null | undefined,
): { language: LanguageCode; script: string } {
  const lang = resolveNudgeLanguage(language ?? detail.task.language);
  const template = TEMPLATES[lang];
  const task = detail.task;
  const starter = detail.steps?.[0]?.title?.trim() || task.title.trim() || 'Open the task';
  const due = formatDue(task.deadlineIso, template);

  const title = truncateChars(task.title.trim() || 'Your task', 90);
  const starterText = truncateChars(starter, 120);

  let script = template.template
    .replaceAll('{title}', title)
    .replaceAll('{due}', due)
    .replaceAll('{starter}', starterText);

  if (typeof task.amountRupees === 'number' && Number.isFinite(task.amountRupees) && task.amountRupees > 0) {
    script += ` ${template.amountLabel}: ${formatAmount(task.amountRupees)}.`;
  }

  return { language: lang, script: truncateChars(script, NUDGE_SCRIPT_MAX_CHARS) };
}
