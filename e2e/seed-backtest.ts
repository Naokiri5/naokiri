import { openDb, closeDb } from '../server/src/db/db.js';
import { storeCandles } from '../server/src/knowledge/research.js';
import { seedStrategies } from '../server/src/lab/lab.js';
import { seedBacktestFixture, synthCandles } from '../server/test/helpers.js';

openDb();
seedStrategies();
seedBacktestFixture();
storeCandles('TESTUSDT', '1h', synthCandles(1500, { t0: Date.UTC(2024, 0, 1) }), 'synthetic browser fixture');
closeDb();
