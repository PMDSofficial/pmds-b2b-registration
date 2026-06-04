// ─────────────────────────────────────────────────────────────────────────────
// POST /api/register-b2b
//
// Riceve i dati del form di registrazione B2B (da Framer) e crea in automatico
// su Shopify: Azienda + Sede + Contatto cliente, taggando il cliente
// "B2B-pending". L'approvazione la fai tu cambiando il tag in "B2B".
//
// Autenticazione Shopify: client credentials grant (app Dev Dashboard).
// Variabili d'ambiente richieste su Vercel:
//   SHOPIFY_SHOP            = pmdsuk
//   SHOPIFY_CLIENT_ID       = <Client ID dell'app>
//   SHOPIFY_CLIENT_SECRET   = <Client Secret dell'app>   (SEGRETO)
//   ALLOWED_ORIGIN          = https://stormy-violet-956113.framer.app  (opz., default *)
// ─────────────────────────────────────────────────────────────────────────────

const SHOP = process.env.SHOPIFY_SHOP
const CLIENT_ID = process.env.SHOPIFY_CLIENT_ID
const CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET
const API_VERSION = "2025-01"
const PENDING_TAG = "B2B-pending"

// Cache token in memoria (riusata finché la lambda resta calda)
let cachedToken = null
let tokenExpiresAt = 0

async function getToken() {
    if (cachedToken && Date.now() < tokenExpiresAt - 60_000) return cachedToken
    const res = await fetch(`https://${SHOP}.myshopify.com/admin/oauth/access_token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "client_credentials",
            client_id: CLIENT_ID,
            client_secret: CLIENT_SECRET,
        }),
    })
    if (!res.ok) {
        const t = await res.text()
        throw new Error(`Token request failed (${res.status}): ${t}`)
    }
    const { access_token, expires_in } = await res.json()
    cachedToken = access_token
    tokenExpiresAt = Date.now() + (expires_in || 86399) * 1000
    return cachedToken
}

async function adminGraphql(query, variables) {
    const token = await getToken()
    const res = await fetch(`https://${SHOP}.myshopify.com/admin/api/${API_VERSION}/graphql.json`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "X-Shopify-Access-Token": token,
        },
        body: JSON.stringify({ query, variables }),
    })
    const json = await res.json()
    if (json.errors) throw new Error(`GraphQL: ${JSON.stringify(json.errors)}`)
    return json.data
}

// ─── Mutations ────────────────────────────────────────────────────────────────
const COMPANY_CREATE = `
mutation companyCreate($input: CompanyCreateInput!) {
  companyCreate(input: $input) {
    company {
      id
      name
      contactRoles(first: 1) { nodes { id } }
      mainContact { id customer { id } }
      locations(first: 1) { nodes { id name } }
    }
    userErrors { field message }
  }
}`

const TAGS_ADD = `
mutation tagsAdd($id: ID!, $tags: [String!]!) {
  tagsAdd(id: $id, tags: $tags) {
    userErrors { field message }
  }
}`

// ─── Validazione ────────────────────────────────────────────────────────────────
function clean(v) {
    return typeof v === "string" ? v.trim() : ""
}
function isEmail(v) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)
}

module.exports = async function handler(req, res) {
    // CORS
    const allowed = process.env.ALLOWED_ORIGIN || "*"
    res.setHeader("Access-Control-Allow-Origin", allowed)
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS")
    res.setHeader("Access-Control-Allow-Headers", "Content-Type")

    if (req.method === "OPTIONS") return res.status(204).end()
    if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" })

    if (!SHOP || !CLIENT_ID || !CLIENT_SECRET) {
        return res.status(500).json({ ok: false, error: "Server non configurato (variabili d'ambiente mancanti)." })
    }

    try {
        const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {}

        // Honeypot anti-spam: campo nascosto "website" deve restare vuoto
        if (clean(body.website)) return res.status(200).json({ ok: true })

        const ragioneSociale = clean(body.ragioneSociale)
        const piva = clean(body.piva)
        const sdiPec = clean(body.sdiPec)
        const email = clean(body.email).toLowerCase()
        const firstName = clean(body.firstName)
        const lastName = clean(body.lastName)
        const phone = clean(body.phone)
        const address1 = clean(body.address1)
        const city = clean(body.city)
        const zip = clean(body.zip)
        const province = clean(body.province) // zoneCode, es. "MI"
        const country = clean(body.country) || "IT"

        // Campi obbligatori
        const missing = []
        if (!ragioneSociale) missing.push("ragioneSociale")
        if (!piva) missing.push("piva")
        if (!email || !isEmail(email)) missing.push("email")
        if (!firstName) missing.push("firstName")
        if (!lastName) missing.push("lastName")
        if (!address1) missing.push("address1")
        if (!city) missing.push("city")
        if (!zip) missing.push("zip")
        if (missing.length) {
            return res.status(400).json({ ok: false, error: "Campi mancanti o non validi", fields: missing })
        }

        const address = {
            address1,
            city,
            zip,
            countryCode: country,
            firstName,
            lastName,
            recipient: ragioneSociale,
            phone: phone || undefined,
            zoneCode: province || undefined,
        }

        const input = {
            company: {
                name: ragioneSociale,
                note: `Registrazione B2B dal sito.\nP.IVA: ${piva}\nSDI/PEC: ${sdiPec || "-"}`,
            },
            companyContact: {
                email,
                firstName,
                lastName,
                phone: phone || undefined,
                locale: "it",
            },
            companyLocation: {
                name: city || "Sede principale",
                phone: phone || undefined,
                taxRegistrationId: piva,
                billingSameAsShipping: true,
                shippingAddress: address,
            },
        }

        const data = await adminGraphql(COMPANY_CREATE, { input })
        const result = data.companyCreate
        if (result.userErrors && result.userErrors.length) {
            return res.status(400).json({ ok: false, error: "Errore creazione azienda", details: result.userErrors })
        }

        const customerId = result.company?.mainContact?.customer?.id
        const companyId = result.company?.id

        // Tag "B2B-pending" sul cliente (in attesa di approvazione)
        if (customerId) {
            await adminGraphql(TAGS_ADD, { id: customerId, tags: [PENDING_TAG] })
        }

        return res.status(200).json({
            ok: true,
            companyId,
            customerId,
            message: "Registrazione ricevuta. Verrai abilitato dopo l'approvazione.",
        })
    } catch (err) {
        console.error("[register-b2b]", err)
        return res.status(500).json({ ok: false, error: "Errore interno", detail: String(err.message || err) })
    }
}
