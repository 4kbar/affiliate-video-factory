import { initializeDatabase } from './database.js';
import { logger } from '../utils/logger.js';

const database = initializeDatabase();
database.close();
logger.info('SQLite database initialized');
