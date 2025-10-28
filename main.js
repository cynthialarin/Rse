const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs-extra');
const { execSync } = require('child_process');

let win;
const configPath = path.join(app.getPath('userData'), 'config.json');

// load/save config (remembers last folder + autoRefresh choice)
function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    return { lastFolder: "", autoRefresh: true };
  }
}
function saveConfig(cfg) {
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');
}

// take messy movie names and ico names and normalize them for fuzzy match
function normalizeName(str) {
  if (!str) return "";
  return str
    .toLowerCase()
    // remove .ico extension if present
    .replace(/\.ico$/i, "")
    // remove years like 1999, 2021, etc.
    .replace(/\b(19|20)\d{2}\b/g, "")
    // remove quality/resolution tags
    .replace(/\b(1080p|720p|2160p|4k|bluray|brrip|webrip|x264|x265|dvd|hdr|web-dl|hdtv)\b/g, "")
    // remove brackets and their contents: (1999), [1080p], {whatever}
    .replace(/[\(\[\{].*?[\)\]\}]/g, "")
    // remove common filler words that shouldn't block match
    .replace(/\b(the|a|and|subs|posters|icons?)\b/g, " ")
    // punctuation/non-alphanumeric -> space
    .replace(/[^a-z0-9]+/g, " ")
    // compress spaces
    .replace(/\s+/g, " ")
    .trim();
}

// simple scoring: shared word overlap + bonus for same first word
function similarityScore(a, b) {
  if (!a || !b) return 0;
  const aset = new Set(a.split(" "));
  const bset = new Set(b.split(" "));
  let score = 0;
  for (const token of aset) {
    if (bset.has(token)) score += 1;
  }
  const aFirst = a.split(" ")[0];
  const bFirst = b.split(" ")[0];
  if (aFirst && bFirst && aFirst === bFirst) score += 1;
  return score;
}

// choose which .ico in Subs & Posters best matches this movie folder name
function pickBestIcon(movieFolderName, icoNames) {
  const targetNorm = normalizeName(movieFolderName);
  let best = null;
  let bestScore = 0;

  icoNames.forEach(icoBase => {
    const normIco = normalizeName(icoBase);
    const score = similarityScore(targetNorm, normIco);
    if (score > bestScore) {
      bestScore = score;
      best = icoBase;
    }
  });

  // If score is 0, it's not even close. We'll say "no match".
  if (bestScore === 0) return null;
  return best;
}

function createWindow() {
  win = new BrowserWindow({
    width: 800,
    height: 560,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });

  win.loadFile('index.html');
}

app.whenReady().then(createWindow);

// UI asks us to open a folder picker
ipcMain.handle('select-folder', async () => {
  const result = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  return result.filePaths[0];
});

// settings round-trip
ipcMain.handle('get-config', () => loadConfig());
ipcMain.handle('save-config', (_, cfg) => saveConfig(cfg));

// main logic triggered by "Apply Icons"
ipcMain.handle('apply-icons', async (_, { folderPath, autoRefresh }) => {
  if (!folderPath) {
    return { log: ["No folder selected."], done: true };
  }

  const fullLog = [];
  const missingFirstPass = []; // movie folders that didn't get an icon on pass 1
  let processedCount = 0;
  let totalFolders = 0;

  // send progress updates back to renderer
  function sendProgress(status) {
    if (win && win.webContents) {
      win.webContents.send('progress-update', status);
    }
  }

  function writeDesktopIni(folder, iconRelPath) {
    const iniPath = path.join(folder, "Desktop.ini");
    const data = `[.ShellClassInfo]\nIconFile=${iconRelPath}\nIconIndex=0\n`;
    fs.writeFileSync(iniPath, data, { encoding: 'utf16le' });

    // mark the folder as system so Explorer honors Desktop.ini
    execSync(`attrib +s "${folder}"`);
    // hide Desktop.ini so it's not annoying
    execSync(`attrib +h "${iniPath}"`);
  }

  // try to set icons for ONE movie folder
  function tryAssignIcon(movieFolder, passLabel) {
    const subsFolder = path.join(movieFolder, "Subs & Posters");

    if (!fs.existsSync(subsFolder)) {
      fullLog.push(`[${passLabel}] Skipped ${movieFolder} (no "Subs & Posters" subfolder)`);
      return false;
    }

    // grab all .ico files inside Subs & Posters (case-insensitive .ico)
    const icoFiles = fs.readdirSync(subsFolder)
      .filter(f => f.toLowerCase().endsWith(".ico"));

    if (icoFiles.length === 0) {
      fullLog.push(`[${passLabel}] No .ico files found in ${subsFolder}`);
      return false;
    }

    // pick best .ico for this movie folder name
    const movieName = path.basename(movieFolder);
    const bestIcon = pickBestIcon(movieName, icoFiles);

    if (!bestIcon) {
      fullLog.push(
        `[${passLabel}] Could not match icon for "${movieName}". Icons seen: [${icoFiles.join(", ")}]`
      );
      return false;
    }

    // 1) assign icon to the main movie folder with relative path
    // 2) assign icon to the Subs & Posters folder itself
    const relativeToMovie = `Subs & Posters\\${bestIcon}`;
    writeDesktopIni(movieFolder, relativeToMovie);
    writeDesktopIni(subsFolder, bestIcon);

    fullLog.push(`[${passLabel}] ✔ Assigned "${bestIcon}" to "${movieName}"`);
    return true;
  }

  // first, count total subfolders so we can show a % complete
  function countFolders(folder) {
    const entries = fs.readdirSync(folder, { withFileTypes: true });
    for (const e of entries) {
      if (e.isDirectory()) {
        totalFolders++;
        countFolders(path.join(folder, e.name));
      }
    }
  }

  // walk folders, attempt assignment, collect misses
  function walkAssign(folder, passLabel, collectMisses) {
    const entries = fs.readdirSync(folder, { withFileTypes: true });

    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const subPath = path.join(folder, e.name);

      sendProgress({
        message: `[${passLabel}] Processing: ${subPath}`,
        processedCount,
        totalFolders
      });

      const hasSubs = fs.existsSync(path.join(subPath, "Subs & Posters"));
      if (hasSubs) {
        const ok = tryAssignIcon(subPath, passLabel);
        if (!ok && collectMisses) {
          missingFirstPass.push(subPath);
        }
      } else {
        fullLog.push(`[${passLabel}] ${subPath} has no "Subs & Posters", skipping`);
      }

      processedCount++;

      sendProgress({
        message: `[${passLabel}] Done: ${subPath}`,
        processedCount,
        totalFolders
      });

      // recurse deeper
      walkAssign(subPath, passLabel, collectMisses);
    }
  }

  // PASS 1
  fullLog.push("=== PASS 1: Initial assignment ===");
  countFolders(folderPath);       // figure out how many directories exist total
  processedCount = 0;
  walkAssign(folderPath, "PASS1", true);

  // PASS 2 (retry only on those that failed, reusing the same fuzzy logic)
  fullLog.push("=== PASS 2: Retry on missing ===");
  for (const missedFolder of missingFirstPass) {
    sendProgress({
      message: `[PASS2] Retrying: ${missedFolder}`,
      processedCount,
      totalFolders
    });

    const ok2 = tryAssignIcon(missedFolder, "PASS2");
    if (!ok2) {
      fullLog.push(`[PASS2] STILL MISSING: ${missedFolder}`);
    } else {
      fullLog.push(`[PASS2] ✔ Fixed on retry: ${missedFolder}`);
    }

    processedCount++;

    sendProgress({
      message: `[PASS2] Done retry: ${missedFolder}`,
      processedCount,
      totalFolders
    });
  }

  // refresh Explorer if user asked
  if (autoRefresh) {
    sendProgress({
      message: `Refreshing Explorer...`,
      processedCount,
      totalFolders
    });

    try {
      execSync(`taskkill /f /im explorer.exe && start explorer.exe`);
    } catch (e) {
      fullLog.push("Explorer refresh failed or was blocked. Folders should update after manual refresh.");
    }
  }

  // final UI ping
  sendProgress({
    message: `Complete.`,
    processedCount: totalFolders,
    totalFolders
  });

  return { log: fullLog, done: true };
});
