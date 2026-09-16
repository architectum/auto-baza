#!/usr/bin/env node

/**
 * Export full Firestore database of auto-baza project to a JSON file.
 * Runs standalone on pure Node.js without additional dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const PROJECT_ID = 'auto-baza';
const DATABASE_URL = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

/**
 * Format date to YYYYMMDDHHmmss format (e.g., 20260912180500)
 */
function getFormattedTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const YYYY = date.getFullYear();
  const MM = pad(date.getMonth() + 1);
  const DD = pad(date.getDate());
  const HH = pad(date.getHours());
  const mm = pad(date.getMinutes());
  const ss = pad(date.getSeconds());
  return `${YYYY}${MM}${DD}${HH}${mm}${ss}`;
}

/**
 * Obtain OAuth2 access token via stored Firebase CLI session
 */
async function getAccessToken() {
  const configPath = path.join(os.homedir(), '.config', 'configstore', 'firebase-tools.json');
  
  if (!fs.existsSync(configPath)) {
    throw new Error(
      `Firebase CLI configuration file not found at: ${configPath}.\n` +
      `Please run in terminal: npx firebase-tools login`
    );
  }

  let config;
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    throw new Error(`Failed to read ${configPath}: ${err.message}`);
  }

  const refreshToken = config.tokens?.refresh_token;
  if (!refreshToken) {
    throw new Error(`Missing refresh_token in ${configPath}. Please run: npx firebase-tools login`);
  }

  const userEmail = config.user?.email || 'Firebase user';
  process.stdout.write(`🔑 Authenticating via Firebase CLI (${userEmail})...\n`);

  // Refresh token via official Google OAuth endpoint
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: '563584335869-fgrhgmd47bqnekij5i8b5pr03ho849e6.apps.googleusercontent.com',
      client_secret: 'j9iVZfS8kkCEFUPaAeJV0sAi',
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });

  if (!tokenRes.ok) {
    const errBody = await tokenRes.text();
    throw new Error(`Failed to refresh Google OAuth token (${tokenRes.status}): ${errBody}`);
  }

  const tokenData = await tokenRes.json();
  return tokenData.access_token;
}

/**
 * Convert Firestore typed values to standard JavaScript values
 */
function decodeFirestoreValue(val) {
  if (val === null || val === undefined) return null;
  if ('stringValue' in val) return val.stringValue;
  if ('integerValue' in val) return parseInt(val.integerValue, 10);
  if ('doubleValue' in val) return val.doubleValue;
  if ('booleanValue' in val) return val.booleanValue;
  if ('timestampValue' in val) return val.timestampValue;
  if ('nullValue' in val) return null;
  if ('bytesValue' in val) return val.bytesValue;
  if ('referenceValue' in val) return val.referenceValue;
  if ('geoPointValue' in val) return val.geoPointValue;
  if ('arrayValue' in val) {
    return (val.arrayValue.values || []).map(decodeFirestoreValue);
  }
  if ('mapValue' in val) {
    return decodeFirestoreFields(val.mapValue.fields || {});
  }
  return val;
}

function decodeFirestoreFields(fields) {
  const obj = {};
  for (const [key, val] of Object.entries(fields || {})) {
    obj[key] = decodeFirestoreValue(val);
  }
  return obj;
}

/**
 * Execute requests with controlled concurrency pool
 */
async function mapConcurrent(items, concurrency, fn) {
  const results = new Array(items.length);
  let currentIndex = 0;

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (currentIndex < items.length) {
      const idx = currentIndex++;
      results[idx] = await fn(items[idx], idx);
    }
  });

  await Promise.all(workers);
  return results;
}

/**
 * Retrieve list of subcollection IDs for a given document path
 */
async function listCollectionIds(parentPath, token) {
  const url = `https://firestore.googleapis.com/v1/${parentPath}:listCollectionIds`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ pageSize: 100 }),
  });

  if (!res.ok) {
    return [];
  }

  const data = await res.json();
  return data.collectionIds || [];
}

/**
 * Retrieve all collection documents with pagination support
 */
async function fetchCollectionDocuments(collectionUrl, token) {
  const documents = [];
  let pageToken = null;

  do {
    let url = `${collectionUrl}?pageSize=300`;
    if (pageToken) {
      url += `&pageToken=${encodeURIComponent(pageToken)}`;
    }

    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!res.ok) {
      if (res.status === 404) return [];
      const body = await res.text();
      throw new Error(`Failed to fetch ${collectionUrl} (${res.status}): ${body}`);
    }

    const data = await res.json();
    if (data.documents && Array.isArray(data.documents)) {
      documents.push(...data.documents);
    }
    pageToken = data.nextPageToken;
  } while (pageToken);

  return documents;
}

/**
 * Recursively fetch document along with its subcollections
 */
async function fetchDocumentRecursive(rawDoc, token, statsCounter) {
  const docId = rawDoc.name.split('/').pop();
  const fields = decodeFirestoreFields(rawDoc.fields);

  const documentData = {
    _id: docId,
    _path: rawDoc.name.replace(`projects/${PROJECT_ID}/databases/(default)/documents/`, ''),
    _createTime: rawDoc.createTime,
    _updateTime: rawDoc.updateTime,
    ...fields,
  };

  // Check for subcollections
  const subCollectionIds = await listCollectionIds(rawDoc.name, token);

  if (subCollectionIds.length > 0) {
    documentData._subcollections = {};

    for (const subId of subCollectionIds) {
      const subUrl = `https://firestore.googleapis.com/v1/${rawDoc.name}/${subId}`;
      const rawSubDocs = await fetchCollectionDocuments(subUrl, token);

      statsCounter[subId] = (statsCounter[subId] || 0) + rawSubDocs.length;

      // Recursively process each subcollection document
      const subDocs = await mapConcurrent(rawSubDocs, 5, (item) =>
        fetchDocumentRecursive(item, token, statsCounter)
      );

      documentData._subcollections[subId] = subDocs;
    }
  }

  return documentData;
}

/**
 * Main export process
 */
async function main() {
  const startTime = Date.now();
  const timestamp = getFormattedTimestamp();
  
  // Allow user to specify custom path or filename via CLI argument
  const customArg = process.argv[2];

  if (customArg === '--help' || customArg === '-h') {
    console.log(`
Usage:
  node scripts/export-database.mjs [filename_or_path]
  npm run export-db

Parameters:
  [filename_or_path]  (Optional) File path or name to save the backup.
                      Defaults to the backups directory:
                      backups/auto-baza-firebase-{current_time}.json,
                      where {current_time} is in YYYYMMDDHHmmss format.

Examples:
  node scripts/export-database.mjs
  node scripts/export-database.mjs backup-today.json
  npm run export-db
`);
    return;
  }

  const backupsDir = path.resolve(process.cwd(), 'backups');
  if (!fs.existsSync(backupsDir)) {
    fs.mkdirSync(backupsDir, { recursive: true });
  }

  let outputPath;
  if (customArg) {
    const filenameWithExt = customArg.endsWith('.json') ? customArg : `${customArg}.json`;
    if (filenameWithExt.includes(path.sep) || filenameWithExt.includes('/')) {
      outputPath = path.resolve(process.cwd(), filenameWithExt);
      const parentDir = path.dirname(outputPath);
      if (!fs.existsSync(parentDir)) {
        fs.mkdirSync(parentDir, { recursive: true });
      }
    } else {
      outputPath = path.join(backupsDir, filenameWithExt);
    }
  } else {
    outputPath = path.join(backupsDir, `auto-baza-firebase-${timestamp}.json`);
  }

  const displayPath = path.relative(process.cwd(), outputPath);

  console.log(`\n======================================================`);
  console.log(`🚗 Auto-Baza: Firestore Database Export`);
  console.log(`Project:     ${PROJECT_ID}`);
  console.log(`Start time:  ${new Date().toLocaleString('en-US')}`);
  console.log(`Output file: ${displayPath}`);
  console.log(`======================================================\n`);

  const token = await getAccessToken();
  console.log(`✅ Authentication successful!\n`);

  // Fetch root collections
  console.log(`🔍 Scanning root collections...`);
  const rootCollections = await listCollectionIds(`projects/${PROJECT_ID}/databases/(default)/documents`, token);
  
  if (rootCollections.length === 0) {
    console.log(`⚠️ No collections found.`);
    return;
  }

  console.log(`📦 Found collections: ${rootCollections.join(', ')}\n`);

  const databaseExport = {};
  const statsCounter = {};

  for (let i = 0; i < rootCollections.length; i++) {
    const colName = rootCollections[i];
    process.stdout.write(`[${i + 1}/${rootCollections.length}] Fetching collection "${colName}"... `);

    const collectionUrl = `${DATABASE_URL}/${colName}`;
    const rawDocs = await fetchCollectionDocuments(collectionUrl, token);
    statsCounter[colName] = rawDocs.length;

    console.log(`${rawDocs.length} documents.`);

    // Fetch documents and subcollections concurrently (pool of 8 requests)
    const processedDocs = await mapConcurrent(rawDocs, 8, async (rawDoc, idx) => {
      if (rawDocs.length > 30 && (idx + 1) % 25 === 0) {
        process.stdout.write(`   ⏳ Processed ${idx + 1} of ${rawDocs.length} documents...\r`);
      }
      return fetchDocumentRecursive(rawDoc, token, statsCounter);
    });

    if (rawDocs.length > 30) {
      process.stdout.write(`   ✅ All ${rawDocs.length} documents processed.                    \n`);
    }

    databaseExport[colName] = processedDocs;
  }

  // Build final JSON payload
  const exportPayload = {
    metadata: {
      projectId: PROJECT_ID,
      exportedAt: new Date().toISOString(),
      timestampFormat: timestamp,
      stats: statsCounter,
    },
    database: databaseExport,
  };

  console.log(`\n💾 Saving to file: ${outputPath}...`);
  fs.writeFileSync(outputPath, JSON.stringify(exportPayload, null, 2), 'utf8');

  const stats = fs.statSync(outputPath);
  const sizeMb = (stats.size / (1024 * 1024)).toFixed(2);
  const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);

  console.log(`\n======================================================`);
  console.log(`🎉 EXPORT COMPLETED SUCCESSFULLY!`);
  console.log(`⏱ Duration:        ${durationSec} s`);
  console.log(`📁 File:            ${displayPath}`);
  console.log(`📊 File size:       ${sizeMb} MB (${stats.size.toLocaleString('en-US')} bytes)`);
  console.log(`📈 Record statistics:`);
  for (const [name, count] of Object.entries(statsCounter)) {
    console.log(`   • ${name.padEnd(16)}: ${count}`);
  }
  console.log(`======================================================\n`);
}

main().catch((err) => {
  console.error('\n❌ Export error:', err);
  process.exit(1);
});
