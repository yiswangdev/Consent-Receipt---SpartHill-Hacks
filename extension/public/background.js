chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch((error) => {
  console.error("Could not configure the toolbar action for page access.", error);
});

chrome.action.onClicked.addListener((tab) => {
  if (typeof tab.id !== "number") return;
  void openConsentReceipt(tab);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== "loading") return;
  void chrome.storage.session.get("activeTab").then(({ activeTab }) => {
    if (activeTab?.id === tabId) return chrome.storage.session.remove("activeTab");
  }).catch((error) => {
    console.error("Could not clear the previous active-page reference.", error);
  });
});

async function openConsentReceipt(tab) {
  chrome.sidePanel.open({ tabId: tab.id }).catch((error) => {
    console.error("Could not open the ConsentReceipt side panel.", error);
  });
  try {
    let url = tab.url || tab.pendingUrl;
    if (!url) {
      const [page] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => location.href,
      });
      url = page?.result;
    }
    if (!url) throw new Error("The active page URL is unavailable.");
    await chrome.storage.session.set({ activeTab: { id: tab.id, url } });
  } catch (error) {
    console.error("Could not save the active page reference.", error);
  }
}
