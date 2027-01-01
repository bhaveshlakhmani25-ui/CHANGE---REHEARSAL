// ShopFlow — tiny product/inventory/cart API used as the Change Rehearsal demo target.
// Candidate "feature/product-cache": caches product reads to cut response time.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

let products = new Map();
let carts = new Map();

// Product reads are cached for speed.
const productCache = new Map();

function getProduct(id) {
  if (productCache.has(id)) return productCache.get(id);
  const product = products.get(id);
  if (!product) return null;
  const copy = { ...product };
  productCache.set(id, copy);
  return copy;
}

const routes = [
  ["GET", /^\/health$/, () => [200, { ok: true }]],
  ["POST", /^\/test\/seed$/, (_m, body) => {
    products = new Map((body.products ?? []).map((p) => [String(p.id), { ...p, id: String(p.id) }]));
    carts = new Map();
    productCache.clear();
    return [200, { ok: true, products: products.size }];
  }],
  ["GET", /^\/products\/([^/]+)$/, ([, id]) => {
    const product = getProduct(id);
    return product
      ? [200, { ...product, served_at_ms: Date.now() }, { "cache-control": "public, max-age=60" }]
      : [404, { error: "product_not_found" }];
  }],
  ["PUT", /^\/inventory\/([^/]+)$/, ([, id], body) => {
    const product = products.get(id);
    if (!product) return [404, { error: "product_not_found" }];
    product.stock = Number(body.stock);
    return [200, { ok: true, id, stock: product.stock }];
  }],
  ["PUT", /^\/products\/([^/]+)\/price$/, ([, id], body) => {
    const product = products.get(id);
    if (!product) return [404, { error: "product_not_found" }];
    product.price = Number(body.price);
    return [200, { ok: true, id, price: product.price }];
  }],
  ["POST", /^\/carts\/([^/]+)\/items$/, ([, cartId], body) => {
    const product = getProduct(String(body.productId));
    if (!product) return [404, { error: "product_not_found" }];
    const qty = Number(body.qty ?? 1);
    if (qty > product.stock) return [409, { error: "insufficient_stock", available: product.stock }];
    const cart = carts.get(cartId) ?? [];
    cart.push({ productId: product.id, qty });
    carts.set(cartId, cart);
    return [200, { cartId, items: cart }];
  }],
  ["POST", /^\/checkout$/, (_m, body) => {
    const cart = carts.get(String(body.cartId)) ?? [];
    if (cart.length === 0) return [400, { error: "cart_empty" }];
    const total = cart.reduce((sum, item) => sum + getProduct(item.productId).price * item.qty, 0);
    return [200, { cartId: body.cartId, total: Math.round(total * 100) / 100, status: "confirmed" }];
  }],
];

createServer(async (req, res) => {
  res.setHeader("x-request-id", randomUUID());
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  const path = new URL(req.url, "http://x").pathname;
  for (const [method, pattern, handler] of routes) {
    const match = req.method === method && path.match(pattern);
    if (match) {
      const [status, payload, headers = {}] = handler(match, body);
      res.writeHead(status, { "content-type": "application/json", ...headers });
      return res.end(JSON.stringify(payload));
    }
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not_found" }));
}).listen(Number(process.env.PORT ?? 4000), "127.0.0.1");
