// PMDS — Sconti automatici attivi (Vercel serverless function)
// ============================================================
// Restituisce la mappa {variantId numerico → percentuale sconto} di TUTTI gli
// sconti automatici percentuali ATTIVI su Shopify. Serve al componente Framer
// "SalePriceProxy" per mostrare in vetrina i prezzi scontati durante i saldi.
//
// AUTOMATICO: legge live gli sconti dall'admin. Quando uno sconto scade
// (data di fine) o viene disattivato, sparisce dalla risposta → il sito
// torna da solo ai prezzi pieni. Nessun intervento manuale.
//
// USO: GET /api/sale
// Risposta: {
//   ok: true,
//   active: true|false,
//   discounts: [{ title, percentage, startsAt, endsAt }],
//   variants: { "45678901234567": 0.3, ... }   // id numerico → frazione sconto
// }
//
// Env (Vercel): SHOPIFY_SHOP, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET,
//   SHOPIFY_API_VERSION, ALLOWED_ORIGIN.
// Scope richiesti: read_discounts, read_products.
//
// Da mettere nel progetto Vercel `b2b-registration` (stesse env già impostate).

const API_VERSION = process.env.SHOPIFY_API_VERSION || "2026-04";

// ─── Auth: client credentials grant (token 24h, cache in memoria) ────────────
let cachedToken = null;
let cachedExp = 0;

async function getAccessToken(shop) {
  const now = Date.now();
  if (cachedToken && now < cachedExp - 60000) return cachedToken;
  const clientId = process.env.SHOPIFY_CLIENT_ID;
  const clientSecret = process.env.SHOPIFY_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new Error("Config mancante: CLIENT_ID/SECRET");
  const r = await fetch(`https://${shop}.myshopify.com/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, grant_type: "client_credentials" }),
  });
  if (!r.ok) throw new Error(`OAuth grant fallito (${r.status})`);
  const data = await r.json();
  if (!data.access_token) throw new Error("Nessun access_token");
  cachedToken = data.access_token;
  cachedExp = now + Number(data.expires_in || 86399) * 1000;
  return cachedToken;
}

async function gql(shop, token, query, variables) {
  const r = await fetch(`https://${shop}.myshopify.com/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify({ query, variables }),
  });
  const data = await r.json();
  if (data.errors) throw new Error("GraphQL: " + JSON.stringify(data.errors));
  return data.data;
}

// ─── Cache risultato in memoria (lambda calda): 5 minuti ─────────────────────
let cachedResult = null;
let cachedResultExp = 0;

async function buildSaleMap(shop, token) {
  // 1. Sconti automatici percentuali attivi + lista prodotti
  const DISCOUNTS = `
  query($after: String) {
    discountNodes(first: 25, query: "status:active", after: $after) {
      nodes {
        id
        discount {
          __typename
          ... on DiscountAutomaticBasic {
            title
            status
            startsAt
            endsAt
            customerGets {
              value { ... on DiscountPercentage { percentage } }
              items {
                ... on DiscountProducts {
                  products(first: 250) {
                    nodes { id }
                    pageInfo { hasNextPage endCursor }
                  }
                }
              }
            }
          }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

  const discounts = [];
  const productPct = new Map(); // productId gid → percentage (frazione, es. 0.3)

  let after = null;
  do {
    const data = await gql(shop, token, DISCOUNTS, { after });
    for (const node of data.discountNodes.nodes) {
      const d = node.discount;
      if (d.__typename !== "DiscountAutomaticBasic") continue;
      if (d.status !== "ACTIVE") continue;
      const pct = d.customerGets && d.customerGets.value && d.customerGets.value.percentage;
      if (!pct || pct <= 0) continue; // solo sconti percentuali
      const prodPage = d.customerGets.items && d.customerGets.items.products;
      if (!prodPage || !prodPage.nodes) continue; // solo sconti su prodotti specifici

      discounts.push({ title: d.title, percentage: pct, startsAt: d.startsAt, endsAt: d.endsAt });
      for (const p of prodPage.nodes) {
        // Se un prodotto è in più sconti, vince lo sconto maggiore
        const prev = productPct.get(p.id) || 0;
        if (pct > prev) productPct.set(p.id, pct);
      }

      // Pagina extra se lo sconto ha >250 prodotti
      let cursor = prodPage.pageInfo.hasNextPage ? prodPage.pageInfo.endCursor : null;
      while (cursor) {
        const more = await gql(
          shop, token,
          `query($id: ID!, $after: String) {
            discountNode(id: $id) {
              discount { ... on DiscountAutomaticBasic {
                customerGets { items { ... on DiscountProducts {
                  products(first: 250, after: $after) {
                    nodes { id }
                    pageInfo { hasNextPage endCursor }
                  }
                } } }
              } }
            }
          }`,
          { id: node.id, after: cursor }
        );
        const pp = more.discountNode.discount.customerGets.items.products;
        for (const p of pp.nodes) {
          const prev = productPct.get(p.id) || 0;
          if (pct > prev) productPct.set(p.id, pct);
        }
        cursor = pp.pageInfo.hasNextPage ? pp.pageInfo.endCursor : null;
      }
    }
    after = data.discountNodes.pageInfo.hasNextPage ? data.discountNodes.pageInfo.endCursor : null;
  } while (after);

  // 2. Varianti dei prodotti in sconto (batch da 8 per restare nei limiti di costo)
  const variants = {};
  const ids = [...productPct.keys()];
  for (let i = 0; i < ids.length; i += 8) {
    const batch = ids.slice(i, i + 8);
    const data = await gql(
      shop, token,
      `query($ids: [ID!]!) {
        nodes(ids: $ids) {
          ... on Product { id variants(first: 100) { nodes { id } } }
        }
      }`,
      { ids: batch }
    );
    for (const p of data.nodes) {
      if (!p) continue;
      const pct = productPct.get(p.id);
      for (const v of p.variants.nodes) {
        const num = String(v.id).replace(/^gid:\/\/shopify\/ProductVariant\//, "");
        variants[num] = pct;
      }
    }
  }

  return { ok: true, active: discounts.length > 0, discounts, variants };
}

function setCors(res, reqOrigin) {
  // Dati pubblici (sconti/percentuali): CORS aperto, così funziona sia dal
  // dominio live che dallo staging Framer senza toccare ALLOWED_ORIGIN.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

module.exports = async (req, res) => {
  setCors(res, req.headers && req.headers.origin);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method not allowed" });

  try {
    const shop = process.env.SHOPIFY_SHOP;
    if (!shop) return res.status(500).json({ ok: false, error: "Config mancante: SHOPIFY_SHOP" });

    const now = Date.now();
    if (!cachedResult || now > cachedResultExp) {
      const token = await getAccessToken(shop);
      cachedResult = await buildSaleMap(shop, token);
      cachedResultExp = now + 5 * 60 * 1000; // 5 min
    }

    // Cache CDN: 5 min fresca + 1 giorno stale-while-revalidate (risposta sempre istantanea)
    res.setHeader("Cache-Control", "public, max-age=60, s-maxage=300, stale-while-revalidate=86400");
    return res.status(200).json(cachedResult);
  } catch (err) {
    return res.status(500).json({ ok: false, error: "Errore interno", details: String((err && err.message) || err) });
  }
};
