const express = require("express");
const { Pool } = require("pg");
const { createClient } = require("redis");

const app = express();
app.use(express.json());

const primaryPool = new Pool({
  host: "localhost",
  port: 5439,
  user: "app",
  password: "app_pwd",
  database: "appdb",
});

const replicaPool = new Pool({
  host: "localhost",
  port: 5433,
  user: "app",
  password: "app_pwd",
  database: "appdb",
});

const redisClient = createClient({
  socket: {
    host: "localhost",
    port: 6379,
    reconnectStrategy: false,
  },
});

let redisConnected = false;

redisClient.on("error", (err) => {
  if (redisConnected) {
    console.warn("Redis disconnected, continuing without cache");
    redisConnected = false;
  }
});

redisClient.on("connect", () => {
  redisConnected = true;
  console.log("✅ Redis connected");
});

redisClient.connect().catch((err) => {
  console.warn(
    "Redis connection failed, continuing without cache:",
    err.message
  );
  redisConnected = false;
});

const CACHE_TTL = 60;

app.get("/products/:id", async (req, res) => {
  const productId = parseInt(req.params.id);

  if (isNaN(productId)) {
    return res.status(400).json({ error: "Invalid product ID" });
  }

  try {
    let cachedProduct = null;
    if (redisConnected) {
      try {
        const cached = await redisClient.get(`product:${productId}`);
        if (cached) {
          cachedProduct = JSON.parse(cached);
          console.log(`Cache HIT for product:${productId}`);
          return res.json(cachedProduct);
        }
      } catch (redisError) {
        redisConnected = false;
        console.warn(
          "Redis read error, falling back to DB:",
          redisError.message
        );
      }
    }

    console.log(`Cache MISS for product:${productId}, reading from replica`);
    let result;
    try {
      result = await replicaPool.query(
        "SELECT id, name, price_cents, updated_at FROM products WHERE id = $1",
        [productId]
      );
    } catch (replicaError) {
      console.warn(
        "Replica unavailable, falling back to primary:",
        replicaError.message
      );
      try {
        result = await primaryPool.query(
          "SELECT id, name, price_cents, updated_at FROM products WHERE id = $1",
          [productId]
        );
      } catch (primaryError) {
        throw new Error(
          `Both replica and primary failed: ${primaryError.message}`
        );
      }
    }

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Product not found" });
    }

    const product = result.rows[0];

    if (redisConnected) {
      try {
        await redisClient.setEx(
          `product:${productId}`,
          CACHE_TTL,
          JSON.stringify(product)
        );
        console.log(`Cached product:${productId} for ${CACHE_TTL}s`);
      } catch (redisError) {
        redisConnected = false;
        console.warn(
          "Redis write error, product returned without cache:",
          redisError.message
        );
      }
    }

    res.json(product);
  } catch (error) {
    console.error("Error in GET /products/:id:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

app.put("/products/:id", async (req, res) => {
  const productId = parseInt(req.params.id);
  const { name, price_cents } = req.body;

  if (isNaN(productId)) {
    return res.status(400).json({ error: "Invalid product ID" });
  }

  if (!name || !price_cents) {
    return res.status(400).json({ error: "name and price_cents are required" });
  }

  try {
    console.log(`Updating product:${productId} on primary`);
    const result = await primaryPool.query(
      "UPDATE products SET name = $1, price_cents = $2, updated_at = NOW() WHERE id = $3 RETURNING id, name, price_cents, updated_at",
      [name, price_cents, productId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Product not found" });
    }

    const updatedProduct = result.rows[0];

    if (redisConnected) {
      try {
        await redisClient.del(`product:${productId}`);
        console.log(`Cache invalidated for product:${productId}`);
      } catch (redisError) {
        redisConnected = false;
        console.warn(
          "Redis delete error, cache may be stale:",
          redisError.message
        );
      }
    }

    res.json(updatedProduct);
  } catch (error) {
    console.error("Error in PUT /products/:id:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

app.get("/products", async (req, res) => {
  try {
    let result;
    try {
      result = await replicaPool.query(
        "SELECT id, name, price_cents, updated_at FROM products ORDER BY id"
      );
    } catch (replicaError) {
      console.warn(
        "Replica unavailable, falling back to primary:",
        replicaError.message
      );
      result = await primaryPool.query(
        "SELECT id, name, price_cents, updated_at FROM products ORDER BY id"
      );
    }
    res.json(result.rows);
  } catch (error) {
    console.error("Error in GET /products:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

app.post("/products", async (req, res) => {
  const { name, price_cents } = req.body;

  if (!name || !price_cents) {
    return res.status(400).json({ error: "name and price_cents are required" });
  }

  try {
    const result = await primaryPool.query(
      "INSERT INTO products (name, price_cents) VALUES ($1, $2) RETURNING id, name, price_cents, updated_at",
      [name, price_cents]
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error("Error in POST /products:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

app.get("/health", async (req, res) => {
  const health = {
    status: "ok",
    primary: "unknown",
    replica: "unknown",
    redis: "unknown",
  };

  try {
    await primaryPool.query("SELECT 1");
    health.primary = "connected";
  } catch (err) {
    health.primary = "disconnected";
  }

  try {
    await replicaPool.query("SELECT 1");
    health.replica = "connected";
  } catch (err) {
    health.replica = "disconnected";
  }

  health.redis = redisConnected ? "connected" : "disconnected";

  res.json(health);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 API server running on http://localhost:${PORT}`);
  console.log(`📝 Endpoints:`);
  console.log(`   GET  /products/:id`);
  console.log(`   PUT  /products/:id`);
  console.log(`   GET  /products`);
  console.log(`   POST /products`);
  console.log(`   GET  /health`);
});
