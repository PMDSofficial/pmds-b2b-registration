// api/sale.js
const SHOP = process.env.SHOPIFY_SHOP // es. "pmds.myshopify.com"
const ADMIN_TOKEN = process.env.SHOPIFY_ADMIN_TOKEN
const QUERY = `
{
  automaticDiscountNodes(first: 20) {
    nodes {
      automaticDiscount {
        ... on DiscountAutomaticBasic {
          title
          status
          endsAt
          customerGets {
            value {
              ... on DiscountPercentage { percentage }
            }
            items {
              ... on DiscountProducts {
                products(first: 100) { nodes { id } }
                productVariants(first: 100) { nodes { id } }
              }
              ... on AllDiscountItems { allItems }
            }
          }
        }
      }
    }
  }
}`
export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*")
  try {
    const r = await fetch(`https://${SHOP}/admin/api/2024-10/graphql.json`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": ADMIN_TOKEN,
      },
      body: JSON.stringify({ query: QUERY }),
    })
    const json = await r.json()
    const discounts = []
    const products = {}
    const variants = {}
    let allItemsPct = null
    const nodes = json?.data?.automaticDiscountNodes?.nodes || []
    for (const node of nodes) {
      const d = node.automaticDiscount
      if (!d || d.status !== "ACTIVE") continue
      const pct = d.customerGets?.value?.percentage
      if (!pct || pct <= 0) continue
      discounts.push({ title: d.title, percentage: pct * 100, endsAt: d.endsAt })
      const items = d.customerGets?.items || {}
      for (const p of items.products?.nodes || []) {
        products[p.id] = pct
      }
      for (const v of items.productVariants?.nodes || []) {
        variants[v.id] = pct
      }
      if (items.allItems) allItemsPct = pct
    }
    const active = discounts.length > 0
    res.status(200).json({
      ok: true,
      active,
      discounts,
      variants,
      products,
      // se lo sconto vale su TUTTO il catalogo:
      ...(allItemsPct ? { allItems: allItemsPct } : {}),
    })
  } catch (e) {
    res.status(200).json({ ok: false, error: String(e) })
  }
}
