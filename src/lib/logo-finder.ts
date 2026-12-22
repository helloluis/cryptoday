import OpenAI from "openai";
import { prisma } from "./db";
import { recordUsage } from "./usage";
import * as fs from "fs";
import * as path from "path";

let _client: OpenAI | null = null;
function getClient(): OpenAI {
  if (!_client) {
    _client = new OpenAI({
      apiKey: process.env.VULTR_INFERENCE_API_KEY,
      baseURL: "https://api.vultrinference.com/v1",
    });
  }
  return _client;
}

const LOGOS_DIR = path.join(process.cwd(), "public", "logos");
// From the server environment only. Never put a key, or a fallback for one, in this file.
const KAMAI_API_KEY = process.env.KAMAI_API_KEY;
const KAMAI_BASE = "https://kamai.b11.dev/api/v1";

// Brands we already have hardcoded logos for — skip these
const KNOWN_BRANDS = new Set([
  "bitcoin",
  "btc",
  "ethereum",
  "eth",
  "solana",
  "sol",
  "xrp",
  "ripple",
  "cardano",
  "ada",
  "bnb",
  "dogecoin",
  "doge",
  "polkadot",
  "dot",
  "avalanche",
  "avax",
  "chainlink",
  "link",
  "uniswap",
  "uni",
  "polygon",
  "matic",
  "tether",
  "usdt",
  "usdc",
  "usd coin",
  "litecoin",
  "ltc",
  "tron",
  "trx",
  "aave",
  "near",
  "sui",
  "stellar",
  "xlm",
  "cosmos",
  "atom",
  "monero",
  "xmr",
  "aptos",
  "apt",
  "arbitrum",
  "arb",
  "optimism",
  "op",
  "filecoin",
  "fil",
  "hedera",
  "hbar",
  "injective",
  "inj",
  "algorand",
  "algo",
  "internet computer",
  "icp",
  "vechain",
  "vet",
  "kaspa",
  "kas",
  "maker",
  "mkr",
  "theta",
  "mantle",
  "mnt",
  "sei",
  "worldcoin",
  "wld",
  "stacks",
  "stx",
  "celestia",
  "tia",
  "lido",
  "ldo",
  "ondo",
  "pepe",
  "the graph",
  "grt",
  "fetch.ai",
  "fet",
  "coinbase",
  "binance",
  "opensea",
  "okx",
  "kucoin",
  "robinhood",
  "circle",
  "blockchain.com",
  "paypal",
  "stripe",
  "revolut",
  "uphold",
]);

interface LogoSearchResult {
  brand: string;
  svgUrl: string | null;
  keywords: string[];
}

/**
 * Use kamai web-search to find SVG logo URLs for a brand, then extract with MiniMax.
 */
async function searchForLogo(brand: string): Promise<LogoSearchResult> {
  try {
    // Step 1: Search the web via kamai for SVG logo URLs
    const searchQuery = encodeURIComponent(
      `${brand} logo svg site:cryptologos.cc OR site:github.com/simple-icons OR site:svgporn.com`,
    );
    const browseResp = await fetch(`${KAMAI_BASE}/browse`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": KAMAI_API_KEY ?? "",
      },
      body: JSON.stringify({
        url: `https://www.google.com/search?q=${searchQuery}`,
        timeout: 20000,
      }),
      signal: AbortSignal.timeout(25000),
    });

    const browseData = (await browseResp.json()) as {
      ok: boolean;
      text?: string;
      links?: Array<{ text: string; href: string }>;
    };

    if (!browseData.ok || (!browseData.text && !browseData.links?.length)) {
      console.error(`[LogoFinder] No search results for "${brand}"`);
      return { brand, svgUrl: null, keywords: [brand.toLowerCase()] };
    }

    // Step 2: Use MiniMax to extract SVG URLs from the search results
    const searchContext = [
      browseData.text?.slice(0, 3000) || "",
      ...(browseData.links || [])
        .slice(0, 20)
        .map((l) => `${l.text}: ${l.href}`)
        .join("\n"),
    ]
      .filter(Boolean)
      .join("\n\n");

    const response = await getClient().chat.completions.create({
      model: "MiniMaxAI/MiniMax-M2.7",
      messages: [
        {
          role: "system",
          content: `You are a helper that finds SVG logo download URLs for cryptocurrency and blockchain brands. You will be given web search results for a brand's logo. Extract the best direct SVG logo URL from the results.

Preferred sources (in order):
1. cryptologos.cc — URL pattern: https://cryptologos.cc/logos/{name}-{ticker}-logo.svg
2. SimpleIcons GitHub — URL pattern: https://raw.githubusercontent.com/simple-icons/simple-icons/develop/icons/{slug}.svg
3. The brand's official GitHub repo or press kit
4. svgporn.com or similar SVG logo collections

Also provide 2-4 lowercase keywords/tickers that match this brand in news article titles.

Respond with ONLY valid JSON (no markdown, no code fences):
{"svgUrl":"https://...direct-link-to.svg","keywords":["keyword1","keyword2"]}

If you cannot find an SVG URL, respond: {"svgUrl":null,"keywords":["keyword1","keyword2"]}`,
        },
        {
          role: "user",
          content: `Search results for "${brand}":\n\n${searchContext}`,
        },
      ],
      temperature: 0.1,
      max_tokens: 1500,
    });

    await recordUsage("logo-extract", response.model, response.usage);

    const raw = response.choices[0]?.message?.content?.trim() || "";
    const cleaned = raw
      .replace(/<think>[\s\S]*?(?:<\/think>|(?=\{|\[)|$)/gi, "")
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();

    try {
      const parsed = JSON.parse(cleaned);
      return {
        brand,
        svgUrl: parsed.svgUrl || null,
        keywords: Array.isArray(parsed.keywords)
          ? parsed.keywords
          : [brand.toLowerCase()],
      };
    } catch {
      console.error(
        `[LogoFinder] Failed to parse response for "${brand}":`,
        raw,
      );
      return { brand, svgUrl: null, keywords: [brand.toLowerCase()] };
    }
  } catch (error) {
    console.error(
      `[LogoFinder] API error for "${brand}":`,
      error instanceof Error ? error.message : error,
    );
    return { brand, svgUrl: null, keywords: [brand.toLowerCase()] };
  }
}

/**
 * Download an SVG from a URL and save it to public/logos/.
 * Returns the filename on success, null on failure.
 */
async function downloadSvg(url: string, brand: string): Promise<string | null> {
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": "CryptoDay-LogoFinder/1.0" },
      redirect: "follow",
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) {
      console.error(`[LogoFinder] HTTP ${response.status} downloading ${url}`);
      return null;
    }

    const text = await response.text();

    // Validate it's actually an SVG
    if (!text.includes("<svg")) {
      console.error(`[LogoFinder] Not an SVG: ${url}`);
      return null;
    }

    const slug = brand
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    const filename = `${slug}-logo.svg`;
    const filepath = path.join(LOGOS_DIR, filename);

    // Don't overwrite existing files
    if (fs.existsSync(filepath)) {
      return filename;
    }

    // Add fill="white" to SVGs that have no fill attribute (SimpleIcons style)
    // so they render visibly on dark backgrounds
    let svgContent = text;
    if (!svgContent.includes("fill=") && !svgContent.includes("fill:")) {
      svgContent = svgContent.replace("<svg ", '<svg fill="white" ');
    }

    fs.writeFileSync(filepath, svgContent, "utf-8");
    console.log(`[LogoFinder] Saved logo: ${filename}`);
    return filename;
  } catch (error) {
    console.error(
      `[LogoFinder] Download error for ${url}:`,
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

/**
 * Attempt to find and download a logo for a brand.
 * Registers it in the BrandLogo table on success.
 */
export async function discoverLogo(
  brand: string,
): Promise<{ found: boolean; filename?: string }> {
  const brandLower = brand.toLowerCase().trim();

  // Skip if it's a known hardcoded brand
  if (KNOWN_BRANDS.has(brandLower)) {
    return { found: false };
  }

  // Check if we already have it in the DB
  const existing = await prisma.brandLogo.findUnique({
    where: { brand: brandLower },
  });
  if (existing) {
    return { found: true, filename: existing.filename };
  }

  // Without a key the search cannot run. Return before anything is stored: a
  // failed search is remembered as "not found" and the brand is never retried.
  if (!KAMAI_API_KEY) {
    return { found: false };
  }

  // Search for a logo URL using Qwen web search
  const result = await searchForLogo(brand);

  if (!result.svgUrl) {
    // Store a "not found" entry so we don't keep searching
    await prisma.brandLogo
      .create({
        data: {
          brand: brandLower,
          keywords: result.keywords,
          filename: "",
          source: "auto-notfound",
        },
      })
      .catch(() => {}); // ignore unique constraint race
    return { found: false };
  }

  // Download the SVG
  const filename = await downloadSvg(result.svgUrl, brandLower);

  if (!filename) {
    return { found: false };
  }

  // Register in DB
  await prisma.brandLogo
    .create({
      data: {
        brand: brandLower,
        keywords: result.keywords,
        filename,
        source: "auto",
      },
    })
    .catch(() => {}); // ignore unique constraint race

  return { found: true, filename };
}

/**
 * Scan recent articles for brands/entities that don't have logos yet.
 * Uses Qwen to extract brand names from article titles, then tries to find logos.
 */
export async function discoverMissingLogos(
  limit = 5,
): Promise<{ discovered: number; brands: string[] }> {
  if (!KAMAI_API_KEY) {
    console.error("[LogoFinder] KAMAI_API_KEY is not set; logo search is off");
    return { discovered: 0, brands: [] };
  }

  // Get recent unique categories that aren't in our known set
  const recentArticles = await prisma.article.findMany({
    where: { analyzed: true },
    orderBy: { publishedAt: "desc" },
    take: 100,
    select: { title: true, category: true },
  });

  // Extract unique entities from titles using Qwen
  const titles = recentArticles.map((a) => a.title).slice(0, 50);

  let brandsToSearch: string[] = [];

  try {
    const response = await getClient().chat.completions.create({
      model: "MiniMaxAI/MiniMax-M2.7",
      messages: [
        {
          role: "system",
          content: `You extract brand/company/project names from crypto news headlines. Given a list of headlines, identify crypto projects, exchanges, companies, and protocols that are mentioned. Only return names that are specific brands (not generic terms like "crypto" or "blockchain").

Respond with ONLY a JSON array of unique brand names, lowercase:
["brand1","brand2","brand3"]`,
        },
        {
          role: "user",
          content: titles.join("\n"),
        },
      ],
      temperature: 0.1,
      max_tokens: 4000,
    });

    await recordUsage("logo-brands", response.model, response.usage);

    const raw = response.choices[0]?.message?.content?.trim() || "";
    const cleaned = raw
      .replace(/<think>[\s\S]*?(?:<\/think>|(?=\{|\[)|$)/gi, "")
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();

    brandsToSearch = JSON.parse(cleaned);
  } catch (error) {
    console.error(
      "[LogoFinder] Failed to extract brands:",
      error instanceof Error ? error.message : error,
    );
    return { discovered: 0, brands: [] };
  }

  // Filter out brands we already know
  const unknownBrands = brandsToSearch.filter(
    (b) => !KNOWN_BRANDS.has(b.toLowerCase()),
  );

  // Check DB for already-attempted brands
  const existingLogos = await prisma.brandLogo.findMany({
    where: { brand: { in: unknownBrands.map((b) => b.toLowerCase()) } },
    select: { brand: true },
  });
  const existingSet = new Set(existingLogos.map((l) => l.brand));

  const newBrands = unknownBrands.filter(
    (b) => !existingSet.has(b.toLowerCase()),
  );

  // Limit how many we discover per run
  const toDiscover = newBrands.slice(0, limit);
  const foundBrands: string[] = [];

  for (const brand of toDiscover) {
    const result = await discoverLogo(brand);
    if (result.found && result.filename) {
      foundBrands.push(brand);
    }
    // Rate limit between searches
    await new Promise((r) => setTimeout(r, 1000));
  }

  return { discovered: foundBrands.length, brands: foundBrands };
}

/**
 * Get all auto-discovered logos from the DB for use in the feed.
 */
export async function getAutoLogos(): Promise<
  Array<{ brand: string; keywords: string[]; filename: string }>
> {
  return prisma.brandLogo.findMany({
    where: {
      source: "auto",
      filename: { not: "" },
    },
    select: { brand: true, keywords: true, filename: true },
  });
}
