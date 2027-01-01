import { isDay } from "./archive.ts";

export const climateProfile = {
  version: 1,
  pageSize: 15,
  defaultCategory: "EVENT",
  sourceCountry: { meaning: "provenance", ZZ: "Global / Unclassified" },
  categories: {
    EVENT: ["event", "meeting", "活动", "会议"],
    DEADLINE: ["deadline", "closing date", "截止", "截止日期"],
    WATCH: ["watch", "watch item", "关注", "关注事项"],
    PUBLICATION: ["publication", "release", "发布", "出版"],
    WEBINAR: ["webinar", "网络研讨会", "线上研讨会"],
    LAUNCH: ["launch", "启动", "启动发布"],
    REVIEW: ["review", "评审", "审查"],
    SUMMIT: ["summit", "峰会"],
    CONFERENCE: ["conference", "大会", "会议大会"],
  },
  periods: {
    all: ["all", "全部"],
    upcoming: ["upcoming", "upcoming or ongoing", "即将开始或正在进行", "未来或进行中"],
    "strictly-future": ["strictly-future", "strictly future", "仅未来开始", "严格未来"],
    uncertain: ["uncertain", "unknown or partial date", "日期不确定", "日期待定"],
    past: ["past", "past or closed", "已过去或关闭", "已过期", "已被取代"],
  },
  sources: {
    ISSB: ["International Sustainability Standards Board", "国际可持续准则理事会"],
    EFRAG: ["European Financial Reporting Advisory Group", "欧洲财务报告咨询组", "欧洲财务报告咨询小组"],
    IPCC: ["Intergovernmental Panel on Climate Change", "政府间气候变化专门委员会"],
    WMO: ["World Meteorological Organization", "世界气象组织"],
    ILO: ["International Labour Organization", "国际劳工组织"],
  },
} as const;

export function alias(value: string, aliases: Record<string, readonly string[]>): string {
  const term = value.trim().toLowerCase();
  return (
    Object.entries(aliases).find(
      ([key, names]) => key.toLowerCase() === term || names.some((name) => name.toLowerCase() === term),
    )?.[0] ?? value.trim()
  );
}

const dateLabelRole = (role: string) => new RegExp("(?:^|[–—(]\\s*|\\s-\\s*)(?:" + role + ")(?=\\s*(?:[().]|$))", "i");

const roles = [
  ["dateLabel", dateLabelRole("comment deadline|consultation deadline"), "consultation-close"],
  ["title", /\bregistration (?:closes?|deadline)\b/i, "registration-close"],
  ["dateLabel", dateLabelRole("registration deadline"), "registration-close"],
  [
    "title",
    /\b(?:consultation|expert review|public comments?|stakeholder feedback) closes?\b|\bcomments? (?:due|deadline)\b/i,
    "consultation-close",
  ],
  ["title", /\bconsultation (?:opens?|launches?)\b/i, "consultation-open"],
  ["title", /\bproposed effective date\b/i, "proposed-effective-date"],
  ["dateLabel", dateLabelRole("proposed effective date"), "proposed-effective-date"],
  ["title", /\b(?:takes? effect|enters? into force|confirmed effective date)\b/i, "confirmed-effective-date"],
  ["dateLabel", dateLabelRole("confirmed effective date"), "confirmed-effective-date"],
] as const;

const scheduleNotes = [
  /^organi[sz]er-confirmed(?:\.| dates\b| and restored\b)/i,
  /^dates (?:now )?(?:organi[sz]er-confirmed|fixed|and host both fixed)\b/i,
  /^corrected from the (?:carried entry|earlier dates) of \d{1,2}[-–]\d{1,2} [a-z]+,\s*verified against the official\b[^.!?\n]*\b(?:conference|meeting|event) (?:page|schedule)\b/i,
];

const scheduleStatements = [
  /\b(?:confirmed by decision|decision [\w./-]+ states|official invitation)\b.{0,120}\bwill take place (?:virtually )?from (?:[a-z]+,\s*)?([^"”.;!?\n]+)/i,
  /\broadmap(?: \d{4}(?:[-–]\d{4})?)? fixes ([^.;!?\n]+)/i,
  /\bpage states\b[^.!?\n]{0,100}\bhas been moved to ([^"”.;!?\n]+)/i,
];

const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

function confirmsStart(text: string, start: string): boolean {
  if (scheduleNotes.some((note) => note.test(text))) return true;

  // A quoted schedule may refer to a different event.
  const month = months[Number(start.slice(5, 7)) - 1] + "[a-z]*";
  const day = start.slice(8).replace(/^0/, "0?");
  const range = "(?:\\s*(?:[-–]|to)\\s*\\d{1,2})?";
  const startDate = new RegExp(
    "^(?:" + day + range + " " + month + "\\b|" + month + " " + day + "\\b" + range + ")(?:,?\\s+(\\d{4})\\b)?",
    "i",
  );
  return scheduleStatements.some((statement) => {
    const dates = text.match(statement)?.[1];
    const match = dates?.match(startDate);
    return !!match && (!match[1] || match[1] === start.slice(0, 4));
  });
}
const applicationTitle =
  /^[^:—–!?]*\b(?:regulation|directive|statute|act|law|rule)\b(?:\s+\([^)]*\))?\s+(?:applies to\s+|starts? to apply(?:\s+to\s+|\s*[:—–-]\s*))\S/i;
const provisional =
  /\b(?:draft|proposed|proposal|tentative|would|could|may (?:apply|start|enter|take effect)|if (?:adopted|approved|enacted))\b/i;

function namesEventEnding(title: string): boolean {
  const subject = title.match(/^([^:;!?—–]+?)\s+(?:ends|closes|concludes)(?=\s*(?:$|[,(]))/i)?.[1];
  const otherMilestone =
    /\b(?:when|whether|how|call for|(?:registration|application|proposal|submission|comment)s? (?:for|to|period|window))\b/i;
  return (
    !!subject &&
    !otherMilestone.test(subject) &&
    (/\b(?:conference|congress|event|forum|meeting|season|session|stocktake|summit|webinar|workshop)$/i.test(subject) ||
      /\b[A-Z]{2,}[- ]?\d+$/.test(subject))
  );
}

export function dateRole(
  entry: { date?: string; endDate?: string; title: string; dateLabel: string; text: string },
  category: string,
) {
  const date = entry.date;
  const hasDay = isDay(date);
  const isProvisional = provisional.test(entry.title + " " + entry.dateLabel);
  const deadline = category === "DEADLINE";
  for (const [field, pattern, role] of roles) {
    const legalMilestone = role === "proposed-effective-date" || role === "confirmed-effective-date";
    if (field === "title" && !deadline && !(legalMilestone && category === "LAUNCH")) continue;
    if (role === "confirmed-effective-date" && (!hasDay || isProvisional)) continue;
    if (pattern.test(entry[field])) return { role, field };
  }
  if (hasDay && deadline && !isProvisional && applicationTitle.test(entry.title)) {
    return { role: "application-start", field: "title" } as const;
  }
  if (category === "PUBLICATION") {
    if (/(?:^|[–—:]\s*|\s-\s*)target completion$/i.test(entry.title)) {
      return { role: "target-completion", field: "title" } as const;
    }
    if (
      /^(?:on or before|no later than|by)\b/i.test(entry.dateLabel) &&
      /\b(?:requires?\b[^.;!?\n]*\bto\s+|must\s+)submit\b[^.;!?\n]*\b(?:no later than|on or before)\b/i.test(entry.text)
    ) {
      return { role: "deadline", field: "text" } as const;
    }
    if (
      hasDay &&
      /^[^:;!?—–]*\bprogram(?:me)? at \S/i.test(entry.title) &&
      !/\b(?:report on|publication|publish(?:ed|es)|releas(?:e|ed|es))\b/i.test(entry.title)
    ) {
      return { role: "event-start", field: "title" } as const;
    }
    return { role: "publication", field: "dateLabel" } as const;
  }
  if (namesEventEnding(entry.title)) return { role: "event-end", field: "title" } as const;
  if (deadline) return { role: "deadline", field: "dateLabel" } as const;
  if (
    category === "REVIEW" &&
    hasDay &&
    isDay(entry.endDate) &&
    date <= entry.endDate &&
    /^[^:;!?—–]*\bexpert review(?: opens?)?\s*$/i.test(entry.title) &&
    !/\b(?:about|discussion of|meeting on)\b/i.test(entry.title)
  ) {
    return { role: "expert-review-open", field: "title" } as const;
  }
  if (hasDay && confirmsStart(entry.text, date)) {
    return { role: "confirmed-start", field: "text" } as const;
  }
  if (hasDay && /(?:^confirmed start(?:$|\s*[–—:])|[–—:]\s*confirmed start$)/i.test(entry.title)) {
    return { role: "confirmed-start", field: "title" } as const;
  }
  if (category === "WATCH" && !hasDay) return { role: "watch", field: "dateLabel" } as const;
  return { role: "event-start", field: "dateLabel" } as const;
}
