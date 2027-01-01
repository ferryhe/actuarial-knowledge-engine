import { join } from "node:path";
import { entries, eventGroups, openArchive, sha256 } from "../../adapters/climate/src/archive.ts";
import type { Entry } from "../../adapters/climate/src/archive.ts";
import { isDay } from "../../domains/climate/src/archive.ts";
import { dateRole } from "../../domains/climate/src/profile.ts";

export const catalogSha256 = "5490dd406db22d4db6c07bfc7695bb37c6c6cbf21dc2d8448d47fcba58258ccf";
const editionIds = [
  "2026-07-monthly",
  "2026-08-1",
  "2026-09-2",
  "2026-09-3",
  "2026-10-4a",
  "2026-10-5",
  "2026-11-6a",
  "2026-12-7",
];
const site = "https://aiclimate.aiforactuaries.org";
const pageSize = 15;

export function record(item: Entry, file: string, label: string, eventGroup?: number) {
  const { issue, ref, text, source, page } = item;
  const approvedUrl = item.urls.find(safeLink);
  return {
    item,
    label,
    eventGroup,
    terms: words([item.title, source, item.host, item.category, text, issue].join(" ")),
    titleTerms: words([item.title, source, item.host].join(" ")),
    evidence: {
      reference: {
        sourceId: sha256(issue + "/" + ref),
        sourceDigest: sha256(JSON.stringify(item)),
        edition: issue,
        field: "text",
        start: 0,
        end: Buffer.byteLength(text),
        quoteSha256: sha256(text),
        sourceLabel: source || "AI Climate Monitor",
        detailId: label + " · " + ref,
      },
      quote: text,
      ...(approvedUrl && { approvedUrl }),
      archiveUrl: site + "/data/" + file,
      page,
    },
  };
}
export type Record = ReturnType<typeof record>;

// Use only a document or article link from the verified public row.
function safeLink(value: string) {
  const url = new URL(value);
  const host = url.hostname;
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.port &&
    (url.pathname !== "/" || Boolean(url.search)) &&
    /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(host) &&
    !/\.(local|internal|localhost|invalid|test|example)$/i.test(host)
  );
}

export async function loadPublicArchive(directory: string) {
  const { catalog, inputs, chunk } = await openArchive(join(directory, "catalog.json"), catalogSha256);
  if (
    catalog.editions.map(({ issue }) => issue).join() !== editionIds.join() ||
    catalog.editions.some(({ issue, month }) => !issue.startsWith(month + "-"))
  )
    throw new Error("Unexpected editions");

  const editions = new Map(catalog.editions.map(({ issue, label }) => [issue, label]));
  const records: Record[] = [];
  const keys = new Set<string>();
  function retain(item: Entry, path: string, eventGroup?: number) {
    const key = item.issue + "/" + item.ref;
    const label = editions.get(item.issue);
    if (!label || keys.has(key)) throw new Error("Unknown or duplicate public record");
    keys.add(key);
    if (item.text.trim()) records.push(record(item, path, label, eventGroup));
  }
  function page(rows: Entry[], offset: number, path: string) {
    if (rows.length !== Math.min(pageSize, catalog.rows.length - offset))
      throw new Error("Incomplete public archive page");
    for (const [i, item] of rows.entries()) {
      const [edition, ref, source, day] = catalog.rows[offset + i];
      if (
        item.issue !== catalog.editions[edition]?.issue ||
        item.ref !== "u" + ref ||
        item.kind !== "updates" ||
        item.source !== catalog.sources[source]?.[0] ||
        item.country !== catalog.sources[source]?.[1] ||
        (item.date ?? "") !== day
      )
        throw new Error("Public record differs from its catalogue row");
      retain(item, path);
    }
  }

  page(catalog.first, 0, "catalog.json");
  for (let i = 1; i < Math.ceil(catalog.rows.length / pageSize); i++) {
    const { data, path } = await chunk("page-" + i, entries);
    page(data, i * pageSize, path);
  }
  const dates = await chunk("dates", eventGroups);
  for (const [groupIndex, group] of dates.data.entries()) {
    if (!group.length) throw new Error("Empty public event group");
    for (const item of group) {
      if (item.kind !== "events") throw new Error("Invalid public event kind");
      retain(item, dates.path, groupIndex);
    }
  }
  for (const edition of editionIds) {
    const { data, path } = await chunk("summary-" + edition, entries);
    if (!data.length) throw new Error("Empty public edition summary");
    for (const item of data) {
      if (item.kind !== "summary" || item.issue !== edition) throw new Error("Invalid public summary edition");
      retain(item, path);
    }
  }

  const manifest = Object.entries(inputs)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([file, input]) => [file, input.jsonSha256]);
  const candidateDigest = sha256(JSON.stringify(manifest));
  if (candidateDigest !== "b92c4c971b008a8ab45b51994fbd14fa9a82952c04827cd4e485f4a8a6c8e229") {
    throw new Error("Public archive manifest differs from the pinned snapshot");
  }
  return {
    records,
    editions,
    snapshot: {
      kbId: "climate",
      arm: "A" as const,
      version: 1,
      inputRevision: "public-beta-" + catalogSha256,
      candidateDigest,
      mode: "public-beta",
    },
  };
}

const aliases: [RegExp, string][] = [
  [/世界气象组织|气象组织/, "wmo"],
  [/世界卫生组织|世卫/, "WHO"],
  [/世界银行/, "world bank"],
  [/非洲开发银行|非洲发展银行|非开行/, "afdb"],
  [/国际保险监督官协会/, "iais"],
  [/绿色金融网络|央行.*绿色/, "ngfs"],
  [/国际能源署/, "iea"],
  [/联合国环境规划署/, "unep"],
  [/联合国开发计划署/, "undp"],
  [/世界资源研究所/, "wri"],
  [/气候融资|气候金融/, "climate finance"],
  [/农业|粮食/, "agriculture food"],
  [/温度|气温|升温/, "temperature"],
  [/高温|热浪/, "heat"],
  [/厄尔尼诺/, "el nino"],
  [/拉尼娜/, "la nina"],
  [/疟疾/, "malaria"],
  [/死亡/, "deaths"],
  [/海平面(?:上升|上涨|升高|抬升)|海面(?:上升|上涨|升高|抬升)/, "sea level rise"],
  [/洪水|洪涝/, "flood"],
  [/干旱/, "drought"],
  [/再保险/, "reinsurance"],
  [/参数/, "parametric"],
  [/保险/, "insurance"],
  [/巨灾|灾害/, "catastrophe"],
  [/损失|理赔/, "loss"],
  [/碳市场|碳交易/, "carbon market"],
  [/碳信用|碳额度|碳信用额/, "carbon credit"],
  [/排放/, "emission"],
  [/适应/, "adaptation"],
  [/韧性/, "resilience"],
  [/大自然|自然相关|自然风险/, "nature"],
  [/水资源|用水|(?<!洪)水风险/, "water"],
  [/莫桑比克/, "mozambique"],
  [/津巴布韦/, "zimbabwe"],
  [/加拿大/, "canada"],
  [/非洲/, "africa"],
  [/中国/, "china"],
  [/全球/, "global"],
  [/自主贡献|国家贡献/, "ndc"],
  [/第三十一届/, "cop31"],
  [/第三十届/, "cop30"],
  [/(?<!十)一月|(?<!\d)1月/, "january"],
  [/(?<!十)二月|(?<!\d)2月/, "february"],
  [/三月|3月/, "march"],
  [/四月|4月/, "april"],
  [/五月|5月/, "may"],
  [/六月|6月/, "june"],
  [/七月|7月/, "july"],
  [/八月|8月/, "august"],
  [/九月|9月/, "september"],
  [/十月|(?<!\d)10月/, "october"],
  [/十一月|(?<!\d)11月/, "november"],
  [/十二月|(?<!\d)12月/, "december"],
];
const stops = new Set(
  (
    "a an and are as at be by can could did do does for from had has have how i in is it its me " +
    "of on or our say said should that the their them then there these they this those to was we were what when where " +
    "which who why will with would much many us you your about report reported reports reporting publication published edition " +
    "tell please summarize summary update updates latest climate monitor more further details detail explain exactly specifically specific else"
  ).split(" "),
);
const months = "january february march april may june july august september october november december".split(" ");
const monthWords = new Map(
  months.flatMap(
    (month) =>
      [
        [month, month],
        [month.slice(0, 3), month],
      ] as const,
  ),
);
monthWords.set("sept", "september");

function words(text: string) {
  const normalized = text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  return new Set(
    (normalized.match(/[a-z0-9]+/g) ?? [])
      .filter((word) => word.length > 1 && (!stops.has(word) || (word === "who" && /\bWHO\b/.test(text))))
      .map((word) => {
        const month = monthWords.get(word);
        if (month) return month;
        if (word.endsWith("ies") && word.length > 5) return word.slice(0, -3) + "y";
        return word.endsWith("s") && word.length > 4 && !word.endsWith("ss") ? word.slice(0, -1) : word;
      }),
  );
}

const summaryRequest =
  /\b(?:summari[sz]e|summary|overview|main points|key points|key findings)\b|总结|概述|要点|摘要|主要内容/iu;
const publicationRequest =
  /\b(?:edition|issue|monthly report|executive summary)\b|这期|那期|月刊|期刊|第\s*\d+\s*[a-z]?\s*期|执行摘要/u;

export const asksForLink = /\b(?:links?|urls?|source page)\b|链接|网址|原文地址/iu;
export const asksForPublisher =
  /\b(?:who (?:published|reported|released|issued|wrote)|(?:which|what) (?:organi[sz]ation|agency|publisher|institution)|publisher|source of)\b|哪[个家一]*机构|谁(?:发布|报道|撰写)|发布方|来源机构/iu;
export const publicationDate =
  /\b(?:publication date|release date|date of publication|(?:when|what date) .*?(?:publish(?:ed)?|released?|issued?))\b|发布(?:日期|时间)|何时发布|什么时候发布|哪天发布/iu;

export function questionIntent(input: string) {
  const question = input.replace(/[“"《][^”"》]+[”"》]/gu, " ");
  if (/\b(?:compare|comparison|contrast|versus|vs|differences?)\b|对比|比较|区别|差异|异同/iu.test(question))
    return "comparison";
  if (summaryRequest.test(question)) return "summary";
  if (
    /\b(?:what did|and what (?!date|time|link|source)|how much|how many|why|explain)\b|解释|为何|为什么|多少|什么内容/iu.test(
      question,
    )
  )
    return "fact";
  if (asksForPublisher.test(question)) return "publisher";
  if (publicationDate.test(question)) return "date";
  if (asksForLink.test(question)) return "link";
  if (/\b(?:when|date)\b|何时|什么时候|哪天|日期/iu.test(question)) return "date";
  return "fact";
}

function sourceRequest(question: string) {
  const intent = questionIntent(question);
  return intent === "publisher" || intent === "link" || (intent === "date" && publicationDate.test(question));
}

export function quotedSubject(question: string) {
  return question
    .match(/[“"《]([^”"》]+)[”"》]/u)?.[1]
    .trim()
    .toLowerCase();
}

export function sourceRows(
  question: string,
  records: readonly Record[],
  filters: FilterRows,
  prior: readonly Record[],
  explicitCutoff: boolean,
) {
  if (!sourceRequest(question)) return;
  const title = quotedSubject(question);
  const normalized = question.toLowerCase();
  const matches = records.filter(({ item }) =>
    title
      ? item.title.toLowerCase() === title
      : item.title.length >= 8 && normalized.includes(item.title.toLowerCase()),
  );
  if (matches.length) return scopedRecords(matches, filters, explicitCutoff);
  if (title)
    return scopedRecords(records, filters, explicitCutoff).filter(({ item }) =>
      item.text.toLowerCase().includes(title),
    );
  const referenced = [...new Set(prior)].filter((row) => sourceOnly(question, row));
  if (referenced.length || sourceOnly(question)) return referenced;
}

// A shortcut must not swallow a second question about the content of a story.
export function sourceOnly(question: string, row?: Record) {
  if (!sourceRequest(question)) return false;
  const remainder = row
    ? question
        .toLowerCase()
        .replace(quotedSubject(question) || row.item.title.toLowerCase(), "")
        .replace(row.item.host.toLowerCase(), "")
        .replace(row.item.source.toLowerCase(), "")
    : question;
  const subject = remainder.replace(
    /请问|请|给我|给出|提供|这篇|这个|它|由|原文|哪个|哪家|谁|机构|来源|发布|报道|日期|时间|什么时候|什么|何时|哪天|链接|网址|的|呢|是|和|吗|可以|一下/gu,
    "",
  );
  return (
    !/\p{Script=Han}/u.test(subject) &&
    questionTerms(subject).every((term) =>
      /^(?:article|original|organi[sz]ation|agency|publisher|issued|released|publish|release|date|source|link|url|give|provide|show|send|share|story)$/u.test(
        term,
      ),
    )
  );
}

const englishMonthYear = new RegExp("\\b(" + [...monthWords.keys()].join("|") + ")\\.?\\s+(20\\d{2})\\b", "giu");
const chineseMonths = "一 二 三 四 五 六 七 八 九 十 十一 十二".split(" ");
const chineseMonthYear = /(?<!\d)(20\d{2})\s*年\s*(0?[1-9]|1[0-2]|十[一二]?|[一二三四五六七八九])\s*月/gu;

export function observationMonths(text: string) {
  const found = new Set(
    Array.from(
      text.matchAll(englishMonthYear),
      ([, month, year]) => year + "-" + (months.indexOf(monthWords.get(month.toLowerCase())!) + 1),
    ),
  );
  for (const [, year, month] of text.matchAll(chineseMonthYear)) {
    found.add(year + "-" + (Number(month) || chineseMonths.indexOf(month) + 1));
  }
  return found;
}

export function requestedObservationMonth(question: string) {
  if (summaryRequest.test(question) && publicationRequest.test(question.toLowerCase())) return undefined;
  const found = observationMonths(question);
  return found.size === 1 ? found.values().next().value : undefined;
}

function summaryEditions(question: string, terms: string[], selected: string | null) {
  const normalized = question.normalize("NFKC").toLowerCase();
  const monthsNamed = terms.filter((term) => months.includes(term)).map((name) => months.indexOf(name) + 1);
  for (const period of observationMonths(normalized)) monthsNamed.push(Number(period.slice(5)));
  const numeric = normalized.match(/(?:^|[^\d])(\d{4})[-年\s](0?[1-9]|1[0-2])(?:月|(?=-|[^\d]|$))/u);
  if (numeric) monthsNamed.push(Number(numeric[2]));
  const years = [...normalized.matchAll(/(?<!\d)(20\d{2})(?!\d)/gu)].map(([year]) => year);
  const exact = normalized.match(/\b20\d{2}-\d{2}-(?:monthly|\d+[a-z]?)\b/u)?.[0];
  const number =
    normalized.match(/\b(?:edition|issue)\s+(\d+[a-z]?)\b(?!-)/u)?.[1] ??
    normalized.match(/第\s*(\d+\s*[a-z]?)\s*期/u)?.[1].replace(/\s+/gu, "");
  if (new Set(monthsNamed).size > 1 || new Set(years).size > 1) return [];
  return editionIds.filter(
    (edition) =>
      (!selected || edition === selected) &&
      (!exact || edition === exact) &&
      (!number || edition.split("-")[2] === number) &&
      (!monthsNamed.length || Number(edition.slice(5, 7)) === monthsNamed[0]) &&
      (!years.length || edition.startsWith(years[0] + "-")),
  );
}

export function comparisonRows(
  question: string,
  records: readonly Record[],
  filters: FilterRows,
  explicitCutoff: boolean,
) {
  if (questionIntent(question) !== "comparison") return;
  const ids = question.match(/\b20\d{2}-\d{2}-(?:monthly|\d+[a-z]?)\b/giu) ?? [];
  if (!ids.length && !/\b(?:editions?|issues?)\b|期|月刊/iu.test(question)) return;
  const terms = questionTerms(
    question.replace(/(?<!\d)(0?[1-9]|1[0-2])\s*月/gu, (_, month) => " " + months[Number(month) - 1] + " "),
  );
  const byNumber = [...question.matchAll(/(?:\b(?:edition|issue)\s+|第\s*)(\d+[a-z]?)\s*期?/giu)].map(
    ([, number]) => "edition " + number,
  );
  const numberedPair = question.match(/\b(?:editions?|issues?)\s+(\d+[a-z]?)\s+(?:and|vs\.?|with)\s+(\d+[a-z]?)\b/iu);
  const numbers = numberedPair ? numberedPair.slice(1).map((number) => "edition " + number) : byNumber;
  const sides = ids.length ? ids : numbers.length === 2 ? numbers : terms.filter((term) => months.includes(term));
  if (sides.length !== 2) return;
  const years = terms.filter((term) => /^20\d{2}$/u.test(term)).join(" ");
  const topic = terms.filter(
    (term) =>
      !months.includes(term) && !/^\d/u.test(term) && !["edition", "issue", "compare", "comparison"].includes(term),
  );
  const score = (row: Record) =>
    topic.reduce((total, term) => total + Number(row.terms.has(term)) + Number(row.titleTerms.has(term)), 0);
  const pair = sides.map((side) =>
    browseRecords(side + " " + years, { kind: "summary" }, records, filters, explicitCutoff)
      .sort((a, b) => score(b) - score(a))
      .slice(0, 3),
  );
  if (!pair[0].length || !pair[1].length || pair[0][0].item.issue === pair[1][0].item.issue) return [];
  return pair.flat();
}

const namedIssuers = [
  /\b(?:Copernicus|C3S)\b|哥白尼/iu,
  /\bNOAA\b|美国国家海洋和大气管理局/iu,
  /\bWMO\b|World Meteorological Organization|世界气象组织/iu,
  /\bWHO\b|World Health Organization|世界卫生组织/iu,
  /\bAfDB\b|African Development Bank|非洲开发银行/iu,
  /\bNGFS\b|绿色金融网络/iu,
  /\bIAIS\b|国际保险监督官协会/iu,
  /\b(?:World Bank|WBG)\b|世界银行/iu,
];
function issuerAttribution(question: string) {
  const attribution = /(?:\b(?:according\s+to|(?:what|how|when|why)\s+(?:did|does|has|have))\s+|根据|据|^)/giu;
  for (const prefix of question.matchAll(attribution)) {
    const start = prefix.index + prefix[0].length;
    const target = question.slice(start);
    const issuer = namedIssuers.find((name) => target.search(name) === 0);
    if (issuer && !/^Who\b/u.test(target)) return { issuer, start, end: start + issuer.exec(target)![0].length };
  }
  return undefined;
}

export function requestedIssuer(question: string) {
  return issuerAttribution(question)?.issuer;
}

function geographicQuestion(question: string) {
  const attribution = issuerAttribution(question);
  if (!attribution) return question;
  const { start, end } = attribution;
  // Keep offsets so deleting a separate location preserves the rest of the original question.
  return question.slice(0, start) + " ".repeat(end - start) + question.slice(end);
}

const locations = [
  [/\b(?:in|across|within|over|for)\s+Canada\b|\bCanada['’]s\b|\bCanadian\b|加拿大/iu, /\b(?:Canada|Canadian)\b/iu],
  [/\b(?:in|across|within|over|for)\s+China\b|\bChina['’]s\b|中国/iu, /\b(?:China|Chinese)\b/iu],
  [
    /\b(?:in|across|within|over|for)\s+Mozambique\b|\bMozambique['’]s\b|\bMozambican\b|莫桑比克/iu,
    /\b(?:Mozambique|Mozambican)\b/iu,
  ],
  [
    /\b(?:in|across|within|over|for)\s+Zimbabwe\b|\bZimbabwe['’]s\b|\bZimbabwean\b|津巴布韦/iu,
    /\b(?:Zimbabwe|Zimbabwean)\b/iu,
  ],
] as const;

export function requestedLocations(question: string) {
  const geographic = geographicQuestion(question);
  return locations.filter(([scope]) => scope.test(geographic)).map(([, evidence]) => evidence);
}

export type FilterRows = {
  asOf: string;
  edition: string | null;
  recordKinds: string[];
  dimensions: { source?: string[]; region?: string[] };
};
function scopedRecords(records: readonly Record[], filters: FilterRows, explicitCutoff: boolean) {
  return records.filter(
    ({ item }) =>
      (!filters.edition || item.issue === filters.edition) &&
      (!explicitCutoff || (item.kind === "updates" && item.date && item.date <= filters.asOf)) &&
      (!filters.recordKinds.length || filters.recordKinds.includes(item.kind)) &&
      (!filters.dimensions.source?.length || filters.dimensions.source.includes(item.source)) &&
      (!filters.dimensions.region?.length || filters.dimensions.region.includes(item.country)),
  );
}

const englishNames = new Intl.DisplayNames("en", { type: "region" });
const chineseNames = new Intl.DisplayNames("zh", { type: "region" });
const subjectPlaces: Partial<{ [code: string]: RegExp }> = {
  US: /\b(?:US(?:A)?|U\.S(?:\.A)?)(?![\p{L}\p{N}]|\.\p{L}|\.?\s*(?:\$|dollars?\b))|\b(?:United States|(?<!Baja )California|Florida|Hawaii|Texas|Louisiana)\b/u,
  CA: /\b(?:Canada|Canadian|Ontario|Quebec|Québec|Alberta|British Columbia|Saskatchewan|Manitoba)\b/iu,
  GB: /\b(?:United Kingdom|British|England|Scotland|Wales|Northern Ireland)\b/iu,
  PH: /\bPhilippin(?:es|e)\b/iu,
};
const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const commonCountryCodes = "US CA GB AU CN IN JP BR MX ZA NZ FR DE IT PH CH KR NL KE BE CI BM".split(" ");

export type Country = { code: string; publisher: boolean; subject: RegExp };
export function requestedCountry(question: string, records: readonly Record[]) {
  const geographic = geographicQuestion(question);
  for (const code of new Set([...commonCountryCodes, ...records.map(({ item }) => item.country)])) {
    if (code === "ZZ") continue;
    const name = englishNames.of(code);
    if (!name || name === code) continue;
    const alternatives =
      code === "US"
        ? "|U\\.?S\\.?A?\\.?(?!\\s*\\$)|United States of America|(?<!South |North |Latin |Central |African )American"
        : code === "GB"
          ? "|UK|U\\.K\\."
          : "";
    const pattern = new RegExp(
      "(?<![\\p{L}\\p{N}])(?:" +
        escapePattern(name) +
        alternatives +
        ")(?![\\p{L}\\p{N}]|\\s*\\$)|" +
        escapePattern(chineseNames.of(code) ?? name),
      "giu",
    );
    const match = [...geographic.matchAll(pattern)].find(
      ([word]) => code !== "US" || word === "US" || word.toLowerCase() !== "us",
    );
    if (!match) continue;
    const before = question.slice(0, match.index);
    const publisher = /(?:\bfrom\s+(?:the\s+)?|来自)\s*$/iu.test(before);
    const subject = subjectPlaces[code] ?? new RegExp("\\b" + escapePattern(name) + "\\b", "iu");
    return {
      country: { code, publisher, subject },
      remainder: before + " " + question.slice(match.index + match[0].length),
    };
  }
  return { country: undefined, remainder: question };
}

const browseWords = new Set(
  "any new news recent current development story headline happening happened change event happening upcoming scheduled hold holding occur upcoming next give share show list listed latest round roundup".split(
    " ",
  ),
);
const overview =
  /(?:\bwhat (?:does|did) (?:this|the latest) (?:edition|issue) (?:say|cover)\b|(?:这|本|最新)期(?:都|主要)?(?:讲|谈|说|介绍)了?什么)/iu;
const browseNews = /\b(?:updates?|news|stories|headlines|developments)\b|新闻|动态|进展|最新消息|近况|更新/iu;
const browseCalendar = /\b(?:upcoming|future|scheduled|coming(?:\s+up)?|next)\b|即将|将要|近期要/iu;
const eventKinds = [
  [/\bwebinars?\b|网络研讨会/iu, /\bwebinars?\b/iu],
  [/\bmeetings?\b|会议/iu, /\bmeetings?\b/iu],
  [/\bconferences?\b|大会/iu, /\bconferences?\b/iu],
  [/\bworkshops?\b|工作坊|研讨会/iu, /\bworkshops?\b/iu],
  [/\bforums?\b|论坛/iu, /\bforums?\b/iu],
  [/\bsummits?\b|峰会/iu, /\bsummits?\b/iu],
] as const;
export function futureCalendar(question: string) {
  return (
    browseCalendar.test(question) &&
    (/\bevents?\b|活动/iu.test(question) || eventKinds.some(([match]) => match.test(question)))
  );
}

export function eventPeriod(question: string) {
  let rest = question.normalize("NFKC");
  const years = new Set<number>();
  const monthsFound = new Set<number>();
  const days = new Set<number>();
  let invalid =
    /\b(?:q[1-4]|quarter|(?:in|during|this|next)\s+(?:spring|summer|autumn|fall|winter)|(?:first|last|second|third|fourth)\s+(?:week|half))\b|季度|春季|夏季|秋季|冬季|(?:上|下)半年|\b\d{1,2}\/(?:\d{1,2}\/)?20\d{2}\b/iu.test(
      rest,
    );
  function erase(pattern: RegExp, accept: (parts: string[]) => void) {
    rest = rest.replace(pattern, (full: string, ...args: unknown[]) => {
      const offset = args.at(-2) as number;
      const source = args.at(-1) as string;
      if (
        /\b(?:between|before|after|until|through|by|since|from|to)\s*$|(?:从|截至|到|至)\s*$|\d\s*[-–—]\s*$/iu.test(
          source.slice(0, offset),
        ) ||
        /^\s*(?:[–—-]\s*\d|\b(?:through|to)\s+\d|之前|之后|以前|以后)/iu.test(source.slice(offset + full.length))
      )
        invalid = true;
      accept(args.slice(0, -2) as string[]);
      return " ";
    });
  }
  const englishMonths = [...monthWords.keys()].join("|");
  const namedMonthDay = new RegExp(
    "\\b(" +
      englishMonths +
      ")\\.?[,\\s]+(\\d{1,2})(?:st|nd|rd|th)?\\b|" +
      "\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(" +
      englishMonths +
      ")\\.?\\b",
    "giu",
  );
  erase(/\b(20\d{2})-(\d{1,2})(?:-(\d{1,2}))?\b/gu, ([year, month, day]) => {
    years.add(Number(year));
    monthsFound.add(Number(month));
    if (day) days.add(Number(day));
  });
  erase(namedMonthDay, ([firstMonth, lastDay, firstDay, lastMonth]) => {
    monthsFound.add(months.indexOf(monthWords.get((firstMonth ?? lastMonth).toLowerCase())!) + 1);
    days.add(Number(firstDay ?? lastDay));
  });
  erase(/(?<!\d)(20\d{2})(?:\s*年)?(?!\d)/gu, ([year]) => years.add(Number(year)));
  erase(
    /(?<!\d)(\d{1,2}|十[一二]?|[一二三四五六七八九])\s*月(?:\s*(\d{1,2}|[一二三四五六七八九十廿卅]+)\s*[日号])?/gu,
    ([month, day]) => {
      monthsFound.add(Number(month) || chineseMonths.indexOf(month) + 1);
      if (day && !/^\d+$/u.test(day)) invalid = true;
      if (day && /^\d+$/u.test(day)) days.add(Number(day));
    },
  );
  erase(new RegExp("\\b(" + englishMonths + ")\\.?(?!\\s+(?:I|we)\\b)\\b", "giu"), ([month]) =>
    monthsFound.add(months.indexOf(monthWords.get(month.toLowerCase())!) + 1),
  );
  if (years.size > 1 || monthsFound.size > 1 || days.size > 1) invalid = true;
  const year = years.values().next().value;
  const month = monthsFound.values().next().value;
  const day = days.values().next().value;
  const date = [year ?? 2000, month, day].map((part) => String(part).padStart(2, "0")).join("-");
  if ((month !== undefined && (month < 1 || month > 12)) || (day !== undefined && !isDay(date))) invalid = true;
  return { year, month, day, rest, invalid };
}

function eventInPeriod(start: string, end: string, period: ReturnType<typeof eventPeriod>) {
  if (period.invalid) return false;
  const { year, month, day } = period;
  if (!year && !month) return true;
  const firstYear = Number(start.slice(0, 4));
  const lastYear = Number(end.slice(0, 4));
  for (let candidate = year ?? firstYear; candidate <= (year ?? lastYear); candidate++) {
    const prefix = [candidate, month, day]
      .filter((part) => part !== undefined)
      .map((part) => String(part).padStart(2, "0"))
      .join("-");
    if (start.slice(0, prefix.length) <= prefix && end.slice(0, prefix.length) >= prefix) return true;
  }
  return false;
}

export function futureEventTopic(question: string, records: readonly Record[]) {
  if (!futureCalendar(question)) return [];
  const { remainder } = requestedCountry(question, records);
  return questionTerms(eventPeriod(remainder).rest.replace(browseCalendar, "")).filter(
    (word) =>
      !browseWords.has(word) &&
      !months.includes(word) &&
      !/^(?:20\d{2}|meeting|webinar|conference|workshop|forum|summit|calendar|discus|discuss|address|cover|focus|include|feature|topic|deal|related)$/.test(
        word,
      ),
  );
}

export function matchesEventTopic(topic: readonly string[], title: string, quote: string) {
  const terms = words(title + " " + quote);
  return topic.every((term) => terms.has(term));
}

const hazardGroups = [
  /\b(?:typhoons?|hurricanes?|tropical (?:cyclones?|storms?))\b|台风|飓风|热带气旋/iu,
  /\b(?:wildfires?|bushfires?|forest fires?)\b|野火|山火|森林火灾/iu,
  /\b(?:flood(?:s|ing)?|inundation)\b|洪水|洪涝|淹水/iu,
  /\b(?:droughts?|water shortages?)\b|干旱|旱灾/iu,
  /\b(?:heat\s*waves?|extreme heat)\b|热浪|极端高温/iu,
  /\b(?:sea.level rise|rising sea levels?)\b|海平面(?:上升|上涨|升高|抬升)/iu,
  /\b(?:severe convective storms?|thunderstorms?|hailstorms?)\b|强对流|雷暴|冰雹灾害/iu,
] as const;

export function requestedHazards(question: string) {
  return hazardGroups.filter((hazard) => hazard.test(question));
}

export function topicalOverview(question: string) {
  if (!overview.test(question)) return false;
  const subject = question.replace(overview, "");
  return /\p{Script=Han}/u.test(subject) || [...words(subject)].some((word) => !browseWords.has(word));
}
const climateMatter =
  /climat(?:e|ic)|wildfire|hurricane|cyclone|heat\s*wave|extreme (?:heat|weather)|flood|drought|sea.level|convective storm|carbon (?:market|credit|emission|removal)|renewable energ|greenhouse gas/iu;
export function updatePassage(text: string) {
  return (
    climateMatter.test(text) &&
    !/\b(?:venue|headquartered|based in|hosted in)\b|\b(?:conference|meeting|summit|webinar|forum)\b[^.;!?]{0,30}\b(?:held|hosted|in|at)\b|\bschedul\w*\b[^.;!?]{0,48}\b(?:event|conference|meeting|summit|webinar|forum)\b/iu.test(
      text,
    )
  );
}

export function localClimatePassage(text: string, place: RegExp) {
  const subject = text
    .replace(/\([^()]*\)/gu, "")
    .replace(
      /\b(?:(?:funded|financed|backed|sponsored|supported) by|(?:funding|financing|backing|support)(?: commitments?)? from)\b[^,;.!?]{0,72}/giu,
      "",
    );
  return updatePassage(text) && place.test(subject);
}

export type Browse = { kind: "updates" | "summary" | "events"; country?: Country };
export function browseIntent(question: string, records: readonly Record[]): Browse | undefined {
  const { country, remainder } = requestedCountry(question, records);
  const topical = [...words(remainder)].filter((term) => !browseWords.has(term) && !/^\d+$/u.test(term));
  const unknownHan = remainder.replace(
    /最近|近期|最新|有什么|有哪些|什么|是否|有没有|想了解|气候变化|气候|新闻|动态|进展|消息|更新|近况|请问|请|关于|来自|发生|报道|的|在|呢|吗/gu,
    "",
  );
  if (questionIntent(question) === "comparison") return;
  if (overview.test(question)) return topicalOverview(question) ? undefined : { kind: "summary" };
  const summarySubject = unknownHan.replace(
    /\d{4}\s*年\s*\d{1,2}\s*月|[一二三四五六七八九十]+月|这期|那期|本期|月刊|期刊|摘要|总结|概述|要点|主要内容/gu,
    "",
  );
  if (
    summaryRequest.test(question) &&
    !/\p{Script=Han}/u.test(summarySubject) &&
    (publicationRequest.test(question.toLowerCase()) || !topical.length)
  ) {
    if (
      topical.every(
        (term) =>
          months.includes(term) ||
          ["executive", "issue", "monthly", "main", "key", "point", "finding", "inaugural"].includes(term),
      )
    ) {
      return { kind: "summary" };
    }
  }
  if (
    futureCalendar(question) &&
    topical.every((term) => /^(?:meeting|webinar|conference|workshop|forum|summit|calendar)$/.test(term)) &&
    !/\p{Script=Han}/u.test(
      unknownHan.replace(/即将|举行|将要|召开的?|活动|网络研讨会|工作坊|会议|大会|研讨会|论坛|峰会|安排|要|举办/gu, ""),
    )
  ) {
    return { kind: "events", country };
  }
  if (
    (browseNews.test(question) || (country && /\b(?:new|latest|recent)\b|最近|最新|近期/iu.test(question))) &&
    !topical.length &&
    !/\p{Script=Han}/u.test(unknownHan)
  )
    return { kind: "updates", country };
  return undefined;
}

export function browseRecords(
  question: string,
  browse: Browse,
  records: readonly Record[],
  filters: FilterRows,
  explicitCutoff: boolean,
) {
  const { kind, country } = browse;
  const selected = scopedRecords(records, filters, kind === "events" ? false : explicitCutoff).filter(
    ({ item }) => item.kind === kind,
  );
  if (kind === "summary") {
    const normalized =
      question +
      " " +
      aliases
        .filter(([pattern]) => pattern.test(question))
        .map(([, term]) => term)
        .join(" ");
    const terms = [...words(normalized)];
    const editions = summaryEditions(question, terms, filters.edition);
    const specific =
      terms.some((term) => months.includes(term) || /^20\d{2}$/u.test(term)) ||
      /\b(?:edition|issue)\s+\d|第\s*\d/iu.test(question);
    if (specific && editions.length !== 1) return [];
    return selected.filter(({ item }) => item.issue === editions.at(-1));
  }
  if (kind === "events") {
    const period = eventPeriod(question);
    if (period.invalid) return [];
    const subtypes = eventKinds.filter(([match]) => match.test(question)).map(([, match]) => match);
    const versions = new Map<number, Record>();
    for (const row of records) {
      if (
        row.item.kind !== "events" ||
        row.eventGroup === undefined ||
        (filters.edition && row.item.issue !== filters.edition)
      )
        continue;
      const prior = versions.get(row.eventGroup);
      if (!prior || editionIds.indexOf(row.item.issue) >= editionIds.indexOf(prior.item.issue))
        versions.set(row.eventGroup, row);
    }
    return selected
      .filter((row) => {
        const { item, eventGroup } = row;
        if (
          (eventGroup !== undefined && versions.get(eventGroup) !== row) ||
          !item.date ||
          item.date <= filters.asOf ||
          !/^(?:EVENT|CONFERENCE|WEBINAR|MEETING)$/iu.test(item.category)
        )
          return false;
        if (
          subtypes.length &&
          !subtypes.some(
            (match) =>
              match.test(item.title + " " + item.category) || match.test(item.text.match(/^[^.!?\n]*/u)?.[0] ?? ""),
          )
        )
          return false;
        if (!eventInPeriod(item.date, item.endDate ?? item.date, period)) return false;
        const { role } = dateRole(item, item.category);
        if (role !== "event-start" && role !== "confirmed-start") return false;
        return (
          !country ||
          (country.publisher ? item.country === country.code : country.subject.test(item.title + " " + item.text))
        );
      })
      .sort((a, b) => a.item.date!.localeCompare(b.item.date!));
  }
  const ground = ({ item }: Record) =>
    localClimatePassage(item.title, country!.subject) || localClimatePassage(item.text, country!.subject);
  return selected
    .filter(
      (row) =>
        climateMatter.test(row.item.title + " " + row.item.text) &&
        (!country || (country.publisher ? row.item.country === country.code || ground(row) : ground(row))),
    )
    .sort((a, b) => (b.item.date ?? b.item.issue).localeCompare(a.item.date ?? a.item.issue));
}

export function questionTerms(question: string) {
  return [
    ...words(
      question.replace(overview, "") +
        " " +
        aliases
          .filter(([pattern]) => pattern.test(question))
          .map(([, en]) => en)
          .join(" "),
    ),
  ];
}

export function publicationTopic(question: string, records: readonly Record[]) {
  if (!topicalOverview(question)) return [];
  return questionTerms(requestedCountry(question, records).remainder).filter(
    (term) => !browseWords.has(term) && !months.includes(term) && !/^\d+$/.test(term),
  );
}

export function needsSearchPlan(question: string, rows: readonly Record[], prior: readonly Record[]) {
  if (rows.length && rows.every((row) => prior.includes(row))) return false;
  if (!/[\p{L}\p{N}]/u.test(question) || /^(?:hi|hello|hey|你好|您好)[\s?!.。！]*$/iu.test(question)) return false;
  if (
    !prior.length &&
    /^(?:(?:by )?how much|what was the anomaly|what (?:did|does) it (?:say|mean)|多少(?:度)?)[\s?!.？。]*$/iu.test(
      question,
    )
  )
    return false;
  const terms = questionTerms(question).filter(
    (term) => !months.includes(term) && !browseWords.has(term) && !/^\d+$/u.test(term),
  );
  if (!terms.length) return true;
  return !rows.some(({ terms: all, titleTerms }) => {
    const matched = terms.filter((term) => all.has(term));
    return (
      (matched.length >= 2 && (matched.length * 2 >= terms.length || matched.some((term) => titleTerms.has(term)))) ||
      (terms.length === 1 && titleTerms.has(terms[0]))
    );
  });
}

export function retrieve(
  records: readonly Record[],
  question: string,
  filters: FilterRows,
  prior: readonly Record[],
  explicitCutoff: boolean,
  extraTerms: readonly string[] = [],
) {
  const terms = [...new Set([...questionTerms(question), ...words(extraTerms.join(" "))])];
  const future = futureCalendar(question);
  const topic = future
    ? [...new Set([...futureEventTopic(question, records), ...words(extraTerms.join(" "))])]
    : terms.filter((word) => !months.includes(word) && !/^\d+$/.test(word) && !browseWords.has(word));
  const issuer = requestedIssuer(question);
  const { country } = requestedCountry(question, records);
  let scoped = (
    future
      ? browseRecords(question, { kind: "events", country }, records, filters, explicitCutoff)
      : scopedRecords(records, filters, explicitCutoff)
  ).filter(
    ({ item }) =>
      (!issuer || issuer.test([item.source, item.host, item.text].join(" "))) &&
      (!country ||
        (country.publisher ? item.country === country.code : country.subject.test(item.title + " " + item.text))),
  );
  if (topicalOverview(question)) {
    const edition = filters.edition ?? editionIds.at(-1);
    scoped = scoped.filter(({ item }) => item.issue === edition);
  }
  const summary = summaryRequest.test(question) && (publicationRequest.test(question.toLowerCase()) || !topic.length);
  if (summary) {
    const eligible = summaryEditions(question, terms, filters.edition);
    const namesEdition =
      terms.some((term) => months.includes(term) || /^20\d{2}$/u.test(term)) ||
      /\b(?:edition|issue)\s+\d|第\s*\d/u.test(question.toLowerCase());
    if (!eligible.length || (namesEdition && eligible.length !== 1)) return [];
    const edition = eligible.at(-1);
    scoped = scoped.filter(({ item }) => item.issue === edition && item.kind === "summary");
    const subject = topic.filter(
      (term) => !["executive", "issue", "monthly", "main", "key", "point", "finding"].includes(term),
    );
    if (!subject.length) return scoped.slice(0, 3);
    topic.splice(0, topic.length, ...subject);
  }

  // A short definite question can rely on a subject that only the preceding quote supplies.
  const followUp =
    /^(?:and\s+)?(?:(?:by )?how (?:much|many)(?: (?:higher|lower|more|less))?(?: (?:was|were) (?:it|they))?|what (?:else|next))[\s?!.]*$/iu.test(
      question,
    ) ||
    /^(?:(?:那|所以|那么)[，,\s]*)?(?:比(?:工业化前|基准|之前|平均水平)(?:高|低)多少|(?:高了|低了|多了|少了|增加了|减少了)?多少(?:度|个百分点|百分比|米|吨|次|年|个月)?|还有什么)[？?。！!\s]*$/u.test(
      question,
    );
  const contextual =
    (topic.length <= 1 &&
      !/\b[A-Z]{2,}\b/u.test(question) &&
      /^(?:and\s+)?(?:what|which|when|where|how) (?:was|were|is|are|did|does|has) (?:the|its|that|those)\b/iu.test(
        question,
      )) ||
    (!topic.length &&
      /^(?:what (?:about |did |does |are |is )?(?:it|that|they|this)\b|(?:why|how) (?:did |does |is |was )?(?:it|that|they|this)\b|(?:please )?(?:tell me more|explain|more detail)|那|这|它|再说|请展开|请详细)/iu.test(
        question,
      ));
  if (followUp || contextual) return prior.filter((row) => scoped.includes(row)).slice(0, 3);
  if (!topic.length) return [];
  const frequencies = new Map(topic.map((term) => [term, scoped.filter(({ terms }) => terms.has(term)).length]));
  return scoped
    .flatMap((row) => {
      const matched = topic.filter((term) => row.terms.has(term));
      if (!matched.length) return [];
      const score = matched.reduce(
        (sum, term) => sum + Math.log(1 + scoped.length / frequencies.get(term)!) * (row.titleTerms.has(term) ? 2 : 1),
        0,
      );
      return [{ row, score: score + terms.filter((term) => !topic.includes(term) && row.terms.has(term)).length }];
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map(({ row }) => row);
}

export { isDay };
