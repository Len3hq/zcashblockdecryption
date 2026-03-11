import { Pool as PgPool } from 'pg';
import { logger } from '../utils/logger';
import { BlockData, RawTransaction } from '../types';

export interface CacheService {
    initialize(): Promise<void>;
    getBlockHash(height: number): Promise<string | null>;
    setBlockHash(height: number, hash: string): Promise<void>;
    getBlock(hash: string): Promise<BlockData | null>;
    setBlock(hash: string, data: BlockData): Promise<void>;
    getRawTx(txid: string): Promise<string | null>;
    setRawTx(txid: string, hex: string): Promise<void>;
    close(): Promise<void>;
}

// In-memory cache implementation (fallback when no database is configured)
class InMemoryCache implements CacheService {
    private blockHashes: Map<number, string> = new Map();
    private blocks: Map<string, BlockData> = new Map();
    private rawTxs: Map<string, string> = new Map();

    async initialize(): Promise<void> {
        logger.info('In-memory cache initialized (no persistence)');
    }

    async getBlockHash(height: number): Promise<string | null> {
        return this.blockHashes.get(height) || null;
    }

    async setBlockHash(height: number, hash: string): Promise<void> {
        this.blockHashes.set(height, hash);
    }

    async getBlock(hash: string): Promise<BlockData | null> {
        return this.blocks.get(hash) || null;
    }

    async setBlock(hash: string, data: BlockData): Promise<void> {
        this.blocks.set(hash, data);
    }

    async getRawTx(txid: string): Promise<string | null> {
        return this.rawTxs.get(txid) || null;
    }

    async setRawTx(txid: string, hex: string): Promise<void> {
        this.rawTxs.set(txid, hex);
    }

    async close(): Promise<void> {
        this.blockHashes.clear();
        this.blocks.clear();
        this.rawTxs.clear();
    }
}

// PostgreSQL implementation
class PostgresCache implements CacheService {
    private pool: PgPool | null = null;
    private config: any;

    constructor(config: any) {
        this.config = config;
    }

    async initialize(): Promise<void> {
        this.pool = new PgPool(this.config);

        await this.pool.query(`
      CREATE TABLE IF NOT EXISTS block_hashes (
        height INTEGER PRIMARY KEY,
        hash TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS blocks (
        hash TEXT PRIMARY KEY,
        data_json JSONB NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS raw_transactions (
        txid TEXT PRIMARY KEY,
        hex TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_block_hashes_height ON block_hashes(height);
      CREATE INDEX IF NOT EXISTS idx_blocks_hash ON blocks(hash);
      CREATE INDEX IF NOT EXISTS idx_raw_tx_txid ON raw_transactions(txid);
    `);

        logger.info('PostgreSQL cache initialized');
    }

    async getBlockHash(height: number): Promise<string | null> {
        if (!this.pool) throw new Error('Database not initialized');
        const result = await this.pool.query('SELECT hash FROM block_hashes WHERE height = $1', [height]);
        return result.rows[0]?.hash || null;
    }

    async setBlockHash(height: number, hash: string): Promise<void> {
        if (!this.pool) throw new Error('Database not initialized');
        await this.pool.query('INSERT INTO block_hashes (height, hash) VALUES ($1, $2) ON CONFLICT (height) DO UPDATE SET hash = $2', [height, hash]);
    }

    async getBlock(hash: string): Promise<BlockData | null> {
        if (!this.pool) throw new Error('Database not initialized');
        const result = await this.pool.query('SELECT data_json FROM blocks WHERE hash = $1', [hash]);
        return result.rows[0]?.data_json || null;
    }

    async setBlock(hash: string, data: BlockData): Promise<void> {
        if (!this.pool) throw new Error('Database not initialized');
        await this.pool.query('INSERT INTO blocks (hash, data_json) VALUES ($1, $2) ON CONFLICT (hash) DO UPDATE SET data_json = $2', [hash, data]);
    }

    async getRawTx(txid: string): Promise<string | null> {
        if (!this.pool) throw new Error('Database not initialized');
        const result = await this.pool.query('SELECT hex FROM raw_transactions WHERE txid = $1', [txid]);
        return result.rows[0]?.hex || null;
    }

    async setRawTx(txid: string, hex: string): Promise<void> {
        if (!this.pool) throw new Error('Database not initialized');
        await this.pool.query('INSERT INTO raw_transactions (txid, hex) VALUES ($1, $2) ON CONFLICT (txid) DO UPDATE SET hex = $2', [txid, hex]);
    }

    async close(): Promise<void> {
        if (this.pool) {
            await this.pool.end();
            this.pool = null;
        }
    }
}

// Factory function to create cache service
// Returns a CacheService that attempts PostgreSQL and falls back to InMemoryCache on failure
export function createCacheService(): CacheService {
    // Check for DATABASE_URL first (Railway/Heroku style)
    const databaseUrl = process.env.DATABASE_URL;
    if (databaseUrl) {
        logger.info('Using DATABASE_URL for PostgreSQL connection');
        const config: any = {
            connectionString: databaseUrl,
            ssl: {
                rejectUnauthorized: false
            },
            connectionTimeoutMillis: 10000,
        };
        return new PostgresCacheWithFallback(config);
    }

    // Check for individual DB_* environment variables
    const host = process.env.DB_HOST;
    const database = process.env.DB_NAME;
    const user = process.env.DB_USER;
    const password = process.env.DB_PASSWORD;

    // If no database is configured, use in-memory cache
    if (!host || !database || !user || !password) {
        logger.warn('No database configuration found. Using in-memory cache (data will not persist across restarts).');
        return new InMemoryCache();
    }

    const config: any = {
        host,
        port: parseInt(process.env.DB_PORT || '5432'),
        database,
        user,
        password,
        connectionTimeoutMillis: 10000,
    };

    // Add SSL configuration if sslmode is specified
    const sslMode = process.env.DB_SSLMODE;
    if (sslMode === 'require') {
        config.ssl = {
            rejectUnauthorized: false
        };
    }

    logger.info(`Connecting to PostgreSQL at ${config.host}:${config.port}/${config.database}`);
    return new PostgresCacheWithFallback(config);
}

// Wrapper that tries PostgreSQL and falls back to InMemoryCache on connection failure
class PostgresCacheWithFallback implements CacheService {
    private delegate: CacheService | null = null;
    private pgConfig: any;

    constructor(config: any) {
        this.pgConfig = config;
    }

    async initialize(): Promise<void> {
        try {
            const pgCache = new PostgresCache(this.pgConfig);
            await pgCache.initialize();
            this.delegate = pgCache;
        } catch (error: any) {
            logger.error(`PostgreSQL connection failed: ${error.message}`);
            logger.warn('Falling back to in-memory cache. Data will not persist across restarts.');
            const fallback = new InMemoryCache();
            await fallback.initialize();
            this.delegate = fallback;
        }
    }

    async getBlockHash(height: number): Promise<string | null> {
        return this.delegate!.getBlockHash(height);
    }

    async setBlockHash(height: number, hash: string): Promise<void> {
        return this.delegate!.setBlockHash(height, hash);
    }

    async getBlock(hash: string): Promise<BlockData | null> {
        return this.delegate!.getBlock(hash);
    }

    async setBlock(hash: string, data: BlockData): Promise<void> {
        return this.delegate!.setBlock(hash, data);
    }

    async getRawTx(txid: string): Promise<string | null> {
        return this.delegate!.getRawTx(txid);
    }

    async setRawTx(txid: string, hex: string): Promise<void> {
        return this.delegate!.setRawTx(txid, hex);
    }

    async close(): Promise<void> {
        if (this.delegate) {
            await this.delegate.close();
        }
    }
}
