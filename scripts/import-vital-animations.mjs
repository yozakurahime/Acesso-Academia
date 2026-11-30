import path from 'node:path';
import { DatabaseStore } from '../src/db.js';
import { seedExerciseCatalog } from '../src/services/exerciseCatalog.js';
import { importVitalPack } from '../src/services/vitalImport.js';

const args = process.argv.slice(2);
const force = args.includes('--force');
const dirArg = args.find((a) => !a.startsWith('--'));
const dataDir = path.resolve(process.env.DATA_DIR || './data');
const sourceDir = path.resolve(dirArg || path.join(dataDir, 'vital-pack'));
const videoDir = path.join(dataDir, 'exercise-videos');

const store = await DatabaseStore.create(path.join(dataDir, 'acesso.db'));
seedExerciseCatalog(store);

const result = importVitalPack(store, sourceDir, { videoDir, force });
console.log('Importação Vital Animations concluída:');
console.log(`- Vídeos encontrados na pasta: ${result.scannedFiles}`);
console.log(`- Exercícios mapeados no catálogo: ${result.mappedCount}`);
console.log(`- Importados/vinculados agora: ${result.imported}`);
console.log(`- Mantidos (já tinham vídeo): ${result.skippedExisting}`);
console.log(`- Sem vídeo correspondente na pasta: ${result.unmatchedCount}`);
