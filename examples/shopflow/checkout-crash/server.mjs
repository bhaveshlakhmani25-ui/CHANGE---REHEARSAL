// ShopFlow — tiny product/inventory/cart API used as the Change Rehearsal demo target.
// Checkout-crash variant: checkout drops the connection instead of answering (a PR that breaks a journey).
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

let products = new Map();
let carts = new Map();

function getProduct(id) {
  return products.get(id) ?? null;
}

const routes = [
  ["GET", /^\/health$/, () => [200, { ok: true }]],
  ["POST", /^\/test\/seed$/, (_m, body) => {
    products = new Map((body.products ?? []).map((p) => [String(p.id), { ...p, id: String(p.id) }]));
    carts = new Map();
    return [200, { ok: true, products: products.size }];
  }],
  ["GET", /^\/products\/([^/]+)$/, ([, id]) => {
    const product = getProduct(id);
    return product ? [200, { ...product, served_at_ms: Date.now() }] : [404, { error: "product_not_found" }];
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
  ["POST", /^\/checkout$/, () => null], // null = drop the connection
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
      const result = handler(match, body);
      if (!result) return req.socket.destroy();
      const [status, payload, headers = {}] = result;
      res.writeHead(status, { "content-type": "application/json", ...headers });
      return res.end(JSON.stringify(payload));
    }
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not_found" }));
}).listen(Number(process.env.PORT ?? 4000), "127.0.0.1");
