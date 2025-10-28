const { ipcRenderer } = require('electron');

let config = { lastFolder: "", autoRefresh: true };

const pathEl = document.getElementById('path');
const autoRefreshEl = document.getElementById('autoRefresh');
const outputEl = document.getElementById('output');
const barInner = document.getElementById('progressBarInner');
const progText = document.getElementById('progressText');

// load saved settings at startup
async function loadConfig() {
  config = await ipcRenderer.invoke('get-config');
  if (config.lastFolder) {
    pathEl.innerText = config.lastFolder;
  }
  autoRefreshEl.checked = config.autoRefresh;
}
loadConfig();

// choose main folder (e.g. E:\Movies)
document.getElementById('selectBtn').addEventListener('click', async () => {
  const folder = await ipcRenderer.invoke('select-folder');
  if (folder) {
    config.lastFolder = folder;
    pathEl.innerText = folder;
  }
});

// save preferences
document.getElementById('saveBtn').addEventListener('click', async () => {
  config.autoRefresh = autoRefreshEl.checked;
  await ipcRenderer.invoke('save-config', config);
  alert('Settings saved!');
});

// run the icon assignment
document.getElementById('runBtn').addEventListener('click', async () => {
  if (!config.lastFolder) {
    alert("Select a folder first!");
    return;
  }

  // reset UI before we start
  outputEl.innerText = "Working...";
  barInner.style.width = "0%";
  progText.innerText = "Starting...";

  // kick off the work in main.js
  const result = await ipcRenderer.invoke('apply-icons', {
    folderPath: config.lastFolder,
    autoRefresh: autoRefreshEl.checked
  });

  // final summary log
  if (result && result.log) {
    outputEl.innerText = result.log.join("\n");
  } else {
    outputEl.innerText = "No log returned.";
  }

  if (result && result.done) {
    progText.innerText = "Complete.";
    barInner.style.width = "100%";
  }
});

// live progress feed from main.js
ipcRenderer.on('progress-update', (_, status) => {
  // status = { message, processedCount, totalFolders }
  const { message, processedCount, totalFolders } = status;

  if (message) {
    progText.innerText = message;
  }

  if (
    typeof processedCount === "number" &&
    typeof totalFolders === "number" &&
    totalFolders > 0
  ) {
    const pct = Math.floor((processedCount / totalFolders) * 100);
    barInner.style.width = pct + "%";
  }
});
