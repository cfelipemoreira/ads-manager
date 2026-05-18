/**
 * Módulo de persistência em arquivo JSON.
 * Interface clara para facilitar migração futura para PostgreSQL/Supabase.
 *
 * Para migrar para banco de dados:
 * - Substitua as funções abaixo por chamadas ao ORM/driver escolhido
 * - A interface (get, set, append, getAll) permanece igual para o resto da app
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname);

function filePath(name) {
  return path.join(DATA_DIR, `${name}.json`);
}

function readFile(name) {
  const fp = filePath(name);
  if (!fs.existsSync(fp)) return null;
  try {
    return JSON.parse(fs.readFileSync(fp, 'utf8'));
  } catch {
    return null;
  }
}

function writeFile(name, data) {
  fs.writeFileSync(filePath(name), JSON.stringify(data, null, 2), 'utf8');
}

// --- Interface pública ---

/**
 * Retorna um valor por chave dentro de um arquivo JSON.
 * Ex: get('accounts', 'active') → string | null
 * MIGRAÇÃO: SELECT value FROM store WHERE name=$1 AND key=$2
 */
function get(file, key) {
  const data = readFile(file);
  if (!data) return null;
  return key ? data[key] : data;
}

/**
 * Define um valor por chave dentro de um arquivo JSON.
 * Ex: set('accounts', 'active', 'act_123')
 * MIGRAÇÃO: INSERT INTO store ... ON CONFLICT DO UPDATE
 */
function set(file, key, value) {
  const data = readFile(file) || {};
  if (key === null) {
    writeFile(file, value);
  } else {
    data[key] = value;
    writeFile(file, data);
  }
}

/**
 * Adiciona um item a um array dentro de um arquivo JSON.
 * Ex: append('history', entry)
 * MIGRAÇÃO: INSERT INTO history (data) VALUES ($1)
 */
function append(file, key, item) {
  const data = readFile(file) || {};

  // Se key for null, trata o arquivo como array direto
  if (key === null) {
    const arr = Array.isArray(data) ? data : [];
    arr.push(item);
    writeFile(file, arr);
    return;
  }

  if (!Array.isArray(data[key])) data[key] = [];
  data[key].push(item);
  writeFile(file, data);
}

/**
 * Retorna todos os itens de um array em um arquivo JSON.
 * MIGRAÇÃO: SELECT * FROM history ORDER BY created_at DESC LIMIT $1
 */
function getAll(file, key, { limit, offset, filter } = {}) {
  const data = readFile(file);
  if (!data) return [];

  let arr;
  if (key === null) {
    arr = Array.isArray(data) ? data : [];
  } else {
    arr = Array.isArray(data[key]) ? data[key] : [];
  }

  if (filter) {
    arr = arr.filter(filter);
  }

  if (offset) arr = arr.slice(offset);
  if (limit) arr = arr.slice(0, limit);

  return arr;
}

module.exports = { get, set, append, getAll };
