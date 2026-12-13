//! The card that asks about recordings waiting for the user's OK (Windows).
//!
//! The user may never open the main window, so a recording that isn't sent on
//! its own asks from a small card above the taskbar: it comes up by itself,
//! never takes the focus, and comes back with a click on the tray icon, which
//! carries a dot while anything waits.
//!
//! The main window owns the recordings and what is done with them. It hands
//! the list over here, already worded; the card page only draws it and
//! reports back what was chosen. Every list has a revision, so a click on an
//! older one is refused and a drawing of an older one doesn't count. A choice
//! counts once the main window has accepted it; unanswered, it is taken back
//! and can be made again.
//!
//! The tray icon is drawn here, also while recording (every system): the dot
//! and the recording's red share it, so neither may overwrite the other.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use tauri::image::Image;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use tokio::sync::{oneshot, watch};

/// Sent to the card page with each new list
pub const PENDING_RECORDINGS_EVENT: &str = "pending-recordings";
/// Sent to the card page with what the mouse does over it (see `pointer`)
pub const PENDING_CARD_POINTER_EVENT: &str = "pending-card-pointer";
/// Sent to the main window when the user decides about a recording
pub const PENDING_RECORDING_CHOICE_EVENT: &str = "pending-recording-choice";

const CARD_LABEL: &str = "pending-card";
const CARD_URL: &str = "pending-card";
const MAIN_LABEL: &str = "main";
const TRAY_ID: &str = "whispering-tray";

/// Logical pixels
const CARD_WIDTH: f64 = 176.0;
const CARD_MARGIN: f64 = 8.0;
/// The card scrolls past this share of the screen's height
const CARD_MAX_HEIGHT_SHARE: f64 = 0.6;

/// How long a recording's card may take to be on screen before it counts as
/// not shown (the caller then uses a plain notification)
const SHOW_TIMEOUT: Duration = Duration::from_secs(5);

/// How long the main window may take to accept a choice
const ANSWER_TIMEOUT: Duration = Duration::from_secs(3);

const DOT_COLOR: [u8; 3] = [0xFF, 0x8C, 0x00];
const RECORDING_COLOR: [u8; 3] = [0xD9, 0x1E, 0x18];

/// A waiting recording as the card shows it: a short line, and what comes up
/// in its place under the mouse. The texts are the main window's.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingRecording {
    recording_id: String,
    /// When it was made
    title: String,
    /// In minutes, like `sent_length`
    length: String,
    /// How much of it goes out, where that reads differently
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sent_length: Option<String>,
    /// Why it waits: under the mouse
    reason: String,
    /// What sending does: with the mouse on that button
    send_hint: String,
    /// Sending is a second try
    #[serde(default)]
    retry: bool,
    /// Everything the question rests on, exactly: not shown, but a choice
    /// made on one basis doesn't hold for another, even if both read the same
    basis: String,
    /// Why what was last chosen for it didn't work out: in place of `reason`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct PendingList {
    revision: u64,
    items: Vec<PendingRecording>,
    /// Recordings already decided about, until the list says what came of it
    chosen: Vec<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PendingChoice {
    recording_id: String,
    basis: String,
    send: bool,
    choice_id: u64,
}

/// What the user decided about a recording
struct Choice {
    id: u64,
    /// The recording as it was shown: the decision is about this
    item: PendingRecording,
    /// Tells the card that the main window accepted the choice; dropped
    /// unused when the choice no longer holds
    answer: Option<oneshot::Sender<()>>,
    accepted_at: Option<Instant>,
}

/// What became of the calls waiting for the card, by revision
#[derive(Clone, Copy, Default, PartialEq, Debug)]
struct Settled {
    /// Up to this one there is nothing to wait for: a list at least this new
    /// was on screen, or the user closed the card, or nothing waits any more
    done: u64,
    /// Up to this one the card couldn't be shown
    failed: u64,
}

impl Settled {
    fn outcome(&self, revision: u64) -> Option<Result<(), String>> {
        if self.done >= revision {
            Some(Ok(()))
        } else if self.failed >= revision {
            Some(Err("The card could not be shown".to_string()))
        } else {
            None
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Drawn {
    revision: u64,
    /// Logical pixels the content takes
    height: f64,
}

#[derive(Default)]
struct Card {
    revision: u64,
    items: Vec<PendingRecording>,
    /// By recording, so a second click isn't passed on
    chosen: HashMap<String, Choice>,
    last_choice: u64,
    /// Whether the card should be on screen
    open: bool,
    drawn: Option<Drawn>,
    /// When the newest call waiting for the card gives up
    deadline: Option<Instant>,
    /// The window didn't come up in time: it is replaced, not used again
    broken: bool,
}

impl Card {
    fn list(&self) -> PendingList {
        PendingList {
            revision: self.revision,
            items: self.items.clone(),
            chosen: self.chosen.keys().cloned().collect(),
        }
    }
}

pub struct PendingCard {
    card: Mutex<Card>,
    settled: watch::Sender<Settled>,
    /// Held while the window is created, shown, hidden or closed, so these
    /// happen one at a time, each on the state as it is by then
    window: tokio::sync::Mutex<()>,
    /// Whether a recording is being made. Held while the tray icon is set,
    /// so the icon that stays is drawn from the newest state. Setting it
    /// waits for the main thread, which therefore must never take this.
    recording: Mutex<bool>,
    show_timeout: Duration,
    answer_timeout: Duration,
}

impl Default for PendingCard {
    fn default() -> Self {
        Self::with_timeouts(SHOW_TIMEOUT, ANSWER_TIMEOUT)
    }
}

impl PendingCard {
    fn with_timeouts(show_timeout: Duration, answer_timeout: Duration) -> Self {
        Self {
            card: Mutex::default(),
            settled: watch::Sender::new(Settled::default()),
            window: tokio::sync::Mutex::default(),
            recording: Mutex::default(),
            show_timeout,
            answer_timeout,
        }
    }

    fn lock(&self) -> MutexGuard<'_, Card> {
        self.card.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Nothing up to `revision` is waited for any more. Called with the card
    /// locked, so a waiting call sees the deadline and this change together.
    fn settle(&self, card: &mut Card, revision: u64) {
        if revision == card.revision {
            card.deadline = None;
        }
        self.settled
            .send_modify(|settled| settled.done = settled.done.max(revision));
    }

    fn fail(&self, card: &mut Card) {
        card.open = false;
        card.broken = true;
        card.drawn = None;
        card.deadline = None;
        self.settled
            .send_modify(|settled| settled.failed = card.revision);
    }

    /// Takes a new list. The card follows it if it is up, and stays closed if
    /// it isn't.
    fn set(&self, items: Vec<PendingRecording>) -> PendingList {
        let mut card = self.lock();
        card.items = items;
        self.renew(&mut card, false)
    }

    /// Asks for the card because of a recording. None if that one isn't
    /// waiting any more: the card isn't opened again for the others.
    fn reveal(&self, recording_id: &str) -> Option<PendingList> {
        let mut card = self.lock();
        card.items
            .iter()
            .any(|item| item.recording_id == recording_id)
            .then(|| self.renew(&mut card, true))
    }

    /// Asks for the card with the list as it is. A new revision all the same:
    /// the last one's wait is over, and this showing has its own.
    fn reopen(&self) -> PendingList {
        let mut card = self.lock();
        self.renew(&mut card, true)
    }

    fn renew(&self, card: &mut Card, reveal: bool) -> PendingList {
        card.revision += 1;
        // A choice holds while its recording is listed as it was shown then,
        // whatever happens to the others. An accepted one the main window
        // did nothing about for a while doesn't block the recording.
        let Card { items, chosen, .. } = &mut *card;
        chosen.retain(|_, choice| {
            items.contains(&choice.item)
                && choice
                    .accepted_at
                    .is_none_or(|at| at.elapsed() < self.answer_timeout)
        });
        if card.items.is_empty() {
            card.open = false;
            self.settle(card, card.revision);
        } else if reveal {
            card.open = true;
            card.deadline = Some(Instant::now() + self.show_timeout);
        }
        card.list()
    }

    /// The user closed the card: whoever waits for it needs no notification
    fn close(&self) {
        let mut card = self.lock();
        card.open = false;
        let revision = card.revision;
        self.settle(&mut card, revision);
    }

    fn draw(&self, revision: u64, height: f64) {
        let mut card = self.lock();
        // An older list: the newer one is on its way to the page
        if revision == card.revision {
            card.drawn = Some(Drawn { revision, height });
        }
    }

    /// What to put on screen now, if the card is wanted and drawn
    fn to_show(&self) -> Option<Drawn> {
        let card = self.lock();
        card.drawn
            .filter(|drawn| card.open && drawn.revision == card.revision)
    }

    /// The window is on screen with `drawn`; false if it isn't wanted by now
    fn shown(&self, drawn: Drawn) -> bool {
        let mut card = self.lock();
        if card.open {
            self.settle(&mut card, drawn.revision);
        }
        card.open
    }

    /// Takes the user's choice, or says why not. What comes back tells when
    /// the main window accepts it.
    fn choose(
        &self,
        recording_id: &str,
        revision: u64,
    ) -> Result<(u64, String, oneshot::Receiver<()>), String> {
        let mut card = self.lock();
        if revision != card.revision {
            return Err("The list has changed since".to_string());
        }
        let Some(item) = card
            .items
            .iter()
            .find(|item| item.recording_id == recording_id)
            .cloned()
        else {
            return Err("This recording isn't waiting".to_string());
        };
        if card.chosen.contains_key(recording_id) {
            return Err("Already chosen".to_string());
        }
        card.last_choice += 1;
        let id = card.last_choice;
        let basis = item.basis.clone();
        let (answer, answered) = oneshot::channel();
        card.chosen.insert(
            recording_id.to_string(),
            Choice {
                id,
                item,
                answer: Some(answer),
                accepted_at: None,
            },
        );
        Ok((id, basis, answered))
    }

    /// The main window is about to act on a choice; false if it must not:
    /// accepted before, taken back, or the recording has changed since
    fn accept(&self, choice_id: u64) -> bool {
        let mut card = self.lock();
        let Some(choice) = card.chosen.values_mut().find(|c| c.id == choice_id) else {
            return false;
        };
        let Some(answer) = choice.answer.take() else {
            return false;
        };
        choice.accepted_at = Some(Instant::now());
        // Nobody listening is fine: the choice counts all the same
        let _ = answer.send(());
        true
    }

    /// Takes a choice back unless it has been accepted; whether it did
    fn take_back(&self, choice_id: u64) -> bool {
        let mut card = self.lock();
        let before = card.chosen.len();
        card.chosen
            .retain(|_, choice| choice.id != choice_id || choice.answer.is_none());
        card.chosen.len() < before
    }

    /// Waits for the main window to accept a choice. Accepting and giving up
    /// both happen with the card locked, so it is always one or the other.
    async fn answer(
        &self,
        choice_id: u64,
        mut answered: oneshot::Receiver<()>,
    ) -> Result<(), String> {
        let in_time = tokio::time::timeout(self.answer_timeout, &mut answered).await;
        let accepted = match in_time {
            Ok(answer) => answer.is_ok(),
            Err(_) if self.take_back(choice_id) => {
                return Err("The main window did not answer".to_string());
            }
            // Accepted or dropped just now
            Err(_) => answered.try_recv().is_ok(),
        };
        if accepted {
            Ok(())
        } else {
            Err("The recording has changed since".to_string())
        }
    }

    /// Waits until a list at least as new as `revision` is on screen, or
    /// there is nothing to wait for. A newer recording's time counts for the
    /// older ones too: its list shows them all, so an older call giving up
    /// never takes the newer card down.
    async fn wait(&self, revision: u64) -> Result<(), String> {
        let mut settled = self.settled.subscribe();
        loop {
            if let Some(outcome) = settled.borrow_and_update().outcome(revision) {
                return outcome;
            }
            let deadline = self
                .lock()
                .deadline
                .unwrap_or_else(|| Instant::now() + self.show_timeout);
            if tokio::time::timeout_at(deadline.into(), settled.changed())
                .await
                .is_ok()
            {
                continue;
            }
            let mut card = self.lock();
            // Unset: settled just now. Later: a newer recording is waited for.
            if card.deadline.is_some_and(|d| d <= Instant::now()) {
                self.fail(&mut card);
            }
        }
    }
}

/// Takes the recordings waiting for the user, for the card and the tray's
/// dot. Doesn't open the card, so the lists can be passed on one after
/// another without waiting for it.
#[tauri::command]
pub async fn set_pending_recordings(
    app: AppHandle,
    pending: State<'_, PendingCard>,
    items: Vec<PendingRecording>,
) -> Result<(), String> {
    only_on_windows()?;
    let list = pending.set(items);
    // The card doesn't depend on the dot; a failure is in the log
    let _ = mark_tray(&app, &pending, None);
    pass_to_page(&app, &list);
    if list.items.is_empty() {
        hide_unless_open(&app, &pending).await;
    }
    Ok(())
}

/// Shows on the tray icon whether a recording is being made: an error means
/// the icon or its tooltip may not show it
// Async, so it doesn't run on the main thread: see `PendingCard::recording`
#[tauri::command]
pub async fn set_tray_recording(
    app: AppHandle,
    pending: State<'_, PendingCard>,
    recording: bool,
) -> Result<(), String> {
    mark_tray(&app, &pending, Some(recording))
}

/// Brings the card up for a recording that waits: an error means it didn't
/// come up, and nothing told the user. Nothing happens if that recording
/// isn't waiting any more.
#[tauri::command]
pub async fn show_pending_card(
    app: AppHandle,
    pending: State<'_, PendingCard>,
    recording_id: String,
) -> Result<(), String> {
    only_on_windows()?;
    match pending.reveal(&recording_id) {
        Some(list) => bring_up(&app, &pending, &list).await,
        None => Ok(()),
    }
}

fn only_on_windows() -> Result<(), String> {
    if cfg!(windows) {
        Ok(())
    } else {
        Err("The card is only available on Windows".to_string())
    }
}

/// The current list, for a card page that has just loaded
#[tauri::command]
pub fn get_pending_recordings(pending: State<'_, PendingCard>) -> PendingList {
    pending.lock().list()
}

/// The card page has drawn a list, `height` logical pixels tall. Returns how
/// tall the card is on screen (a long list scrolls), if it is.
#[tauri::command]
pub async fn pending_card_drawn(
    app: AppHandle,
    pending: State<'_, PendingCard>,
    revision: u64,
    height: f64,
) -> Result<Option<f64>, String> {
    pending.draw(revision, height);
    Ok(show_if_drawn(&app, &pending).await)
}

/// Passes the user's choice on to the main window; an error means nothing
/// will be done about it, and it can be made again
#[tauri::command]
pub async fn choose_pending_recording(
    app: AppHandle,
    pending: State<'_, PendingCard>,
    recording_id: String,
    send: bool,
    revision: u64,
) -> Result<(), String> {
    let (choice_id, basis, answered) = pending.choose(&recording_id, revision)?;
    let choice = PendingChoice {
        recording_id,
        basis,
        send,
        choice_id,
    };
    let outcome = match app.emit_to(MAIN_LABEL, PENDING_RECORDING_CHOICE_EVENT, choice) {
        Ok(()) => pending.answer(choice_id, answered).await,
        Err(e) => {
            pending.take_back(choice_id);
            Err(format!("Could not pass on the choice: {}", e))
        }
    };
    if let Err(e) = &outcome {
        log::warn!("Pending card: choice not taken: {}", e);
        // No longer chosen: also for a page loaded since
        let list = pending.lock().list();
        pass_to_page(&app, &list);
    }
    outcome
}

/// The main window calls this before acting on a choice, and acts only if
/// told true. Its next list says what came of it.
#[tauri::command]
pub fn accept_pending_choice(pending: State<'_, PendingCard>, choice_id: u64) -> bool {
    pending.accept(choice_id)
}

/// Closes the card without deciding; the recordings keep waiting
#[tauri::command]
pub async fn close_pending_card(
    app: AppHandle,
    pending: State<'_, PendingCard>,
) -> Result<(), String> {
    pending.close();
    hide_unless_open(&app, &pending).await;
    Ok(())
}

/// A click on the tray icon: opens the card, or closes it if it is open.
/// With nothing waiting, or if the card won't come up, it is the main window
/// that opens.
pub fn on_tray_click(app: &AppHandle, show_main: fn(&AppHandle)) {
    if app.state::<PendingCard>().lock().items.is_empty() {
        show_main(app);
        return;
    }
    // Creating a window inside an event handler can deadlock on Windows
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let pending = app.state::<PendingCard>();
        let is_up = app
            .get_webview_window(CARD_LABEL)
            .is_some_and(|window| window.is_visible().unwrap_or(false));
        if is_up {
            pending.close();
            hide_unless_open(&app, &pending).await;
            return;
        }
        let list = pending.reopen();
        if let Err(e) = bring_up(&app, &pending, &list).await {
            log::warn!("Pending card: {}; opening the main window", e);
            show_main(&app);
        }
    });
}

/// For a page that is there already; one still loading asks for the list
fn pass_to_page(app: &AppHandle, list: &PendingList) {
    if let Err(e) = app.emit_to(CARD_LABEL, PENDING_RECORDINGS_EVENT, list) {
        log::warn!("Pending card: could not pass on the list: {}", e);
    }
}

/// Gets the card on screen with `list` (or a newer one) and waits for it.
/// The window comes up once its page has drawn the list.
async fn bring_up(
    app: &AppHandle,
    pending: &PendingCard,
    list: &PendingList,
) -> Result<(), String> {
    pass_to_page(app, list);
    if let Err(e) = ensure_window(app, pending).await {
        log::warn!("Pending card: could not create the window: {}", e);
        let mut card = pending.lock();
        // With a newer list, this one is up to the newer call
        if card.revision == list.revision {
            pending.fail(&mut card);
        }
    }
    let outcome = pending.wait(list.revision).await;
    if outcome.is_err() {
        // A card that doesn't respond isn't left on screen. Not waited for:
        // the caller has a notification to show.
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let pending = app.state::<PendingCard>();
            let _window = pending.window.lock().await;
            if let Err(e) = remove_broken(&app, &pending).await {
                log::warn!("Pending card: {}", e);
            }
        });
    }
    outcome
}

async fn ensure_window(app: &AppHandle, pending: &PendingCard) -> Result<(), String> {
    let _window = pending.window.lock().await;
    remove_broken(app, pending).await?;
    if app.get_webview_window(CARD_LABEL).is_some() {
        return Ok(());
    }
    pending.lock().drawn = None;
    // Hidden until its page has drawn the list. Showing it doesn't take the
    // focus from the window the user is working in; `pointer` sees to it that
    // clicking doesn't either.
    let window = WebviewWindowBuilder::new(app, CARD_LABEL, WebviewUrl::App(CARD_URL.into()))
        .title("Whispering")
        .inner_size(CARD_WIDTH, 160.0)
        .visible(false)
        .focused(false)
        .focusable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .decorations(false)
        .resizable(false)
        .build()
        .map_err(|e| e.to_string())?;
    #[cfg(windows)]
    if let Err(e) = pointer::take_over(&window).await {
        // Better no card than one that takes the focus when clicked
        pending.lock().broken = true;
        remove_broken(app, pending).await?;
        return Err(e);
    }
    #[cfg(not(windows))]
    let _ = window;
    Ok(())
}

/// Closes a window that didn't come up in time. Called with `window` held.
async fn remove_broken(app: &AppHandle, pending: &PendingCard) -> Result<(), String> {
    if !pending.lock().broken {
        return Ok(());
    }
    if let Some(window) = app.get_webview_window(CARD_LABEL) {
        window.destroy().map_err(|e| e.to_string())?;
        // Its label is free only once it is gone
        let start = Instant::now();
        while app.get_webview_window(CARD_LABEL).is_some() {
            if start.elapsed() > Duration::from_secs(1) {
                return Err("the old window won't close".to_string());
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    pending.lock().broken = false;
    Ok(())
}

/// The card's height on screen in logical pixels, if that is where it is now
async fn show_if_drawn(app: &AppHandle, pending: &PendingCard) -> Option<f64> {
    let _window = pending.window.lock().await;
    let drawn = pending.to_show()?;
    let window = app.get_webview_window(CARD_LABEL)?;
    let height = match place(app, &window, drawn.height) {
        Ok(height) => height,
        Err(e) => {
            log::warn!("Pending card: could not place the window: {}", e);
            None
        }
    };
    let visible = window.show().and_then(|()| window.is_visible());
    match visible {
        Ok(true) => {
            if pending.shown(drawn) {
                return height;
            }
            let _ = window.hide();
        }
        Ok(false) => log::warn!("Pending card: the window stayed hidden"),
        Err(e) => log::warn!("Pending card: could not show the window: {}", e),
    }
    None
}

async fn hide_unless_open(app: &AppHandle, pending: &PendingCard) {
    let _window = pending.window.lock().await;
    if pending.lock().open {
        return;
    }
    if let Some(window) = app.get_webview_window(CARD_LABEL) {
        if let Err(e) = window.hide() {
            log::warn!("Pending card: could not hide the window: {}", e);
        }
    }
}

/// Clicking a webview makes its window the active one, whatever the window's
/// styles say: the mouse goes straight to WebView2's own window, in another
/// process, and that one answers for it. A dictation after a click on the
/// card would then be typed into the card. So here the webview gets no mouse
/// at all; the window around it does, and passes on what happens to the page.
#[cfg(windows)]
mod pointer {
    use super::{CARD_LABEL, PENDING_CARD_POINTER_EVENT};
    use serde::Serialize;
    use tauri::{Emitter, Manager, WebviewWindow};
    use tokio::sync::{mpsc, oneshot};
    use windows::core::w;
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::UI::Controls::WM_MOUSELEAVE;
    use windows::Win32::UI::Input::KeyboardAndMouse::{EnableWindow, IsWindowEnabled};
    use windows::Win32::UI::Input::Touch::UnregisterTouchWindow;
    use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{
        FindWindowExW, MA_NOACTIVATE, WHEEL_DELTA, WM_LBUTTONDBLCLK, WM_LBUTTONDOWN, WM_LBUTTONUP,
        WM_MOUSEACTIVATE, WM_MOUSEMOVE, WM_MOUSEWHEEL, WM_NCDESTROY,
    };

    const SUBCLASS_ID: usize = 1;

    /// Positions are in physical pixels from the page's top left corner, and
    /// go past its edges while a button pressed on it is held
    #[derive(Clone, Serialize)]
    #[serde(tag = "kind", rename_all = "camelCase")]
    enum Pointer {
        Move {
            x: i32,
            y: i32,
        },
        Down {
            x: i32,
            y: i32,
        },
        Up {
            x: i32,
            y: i32,
        },
        Leave,
        /// Notches, positive away from the user
        Wheel {
            notches: f64,
        },
    }

    pub async fn take_over(window: &WebviewWindow) -> Result<(), String> {
        let app = window.app_handle().clone();
        let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
        let (events, mut received) = mpsc::unbounded_channel::<Pointer>();
        let (done, outcome) = oneshot::channel();
        // A window's procedure can be changed only on its own thread
        app.run_on_main_thread(move || {
            let _ = done.send(install(HWND(hwnd as _), events));
        })
        .map_err(|e| e.to_string())?;
        outcome.await.map_err(|e| e.to_string())??;

        // Passed on from here, in order, rather than from inside the window's
        // procedure. Ends when the window does.
        tauri::async_runtime::spawn(async move {
            while let Some(event) = received.recv().await {
                if let Err(e) = app.emit_to(CARD_LABEL, PENDING_CARD_POINTER_EVENT, event) {
                    log::warn!("Pending card: could not pass on the mouse: {}", e);
                }
            }
        });
        Ok(())
    }

    fn install(card: HWND, events: mpsc::UnboundedSender<Pointer>) -> Result<(), String> {
        unsafe {
            let webview = FindWindowExW(Some(card), None, w!("WRY_WEBVIEW"), None)
                .map_err(|e| format!("no webview in the window: {}", e))?;
            let events = Box::into_raw(Box::new(events));
            if !SetWindowSubclass(card, Some(procedure), SUBCLASS_ID, events as usize).as_bool() {
                drop(Box::from_raw(events));
                return Err("could not follow the window's mouse".to_string());
            }
            // What is over a disabled window goes to the one around it
            let _ = EnableWindow(webview, false);
            if IsWindowEnabled(webview).as_bool() {
                return Err("could not keep the mouse from the webview".to_string());
            }
            // Touch then arrives as mouse messages. Fails where the window
            // wasn't registered for it: no touch screen.
            let _ = UnregisterTouchWindow(card);
        }
        Ok(())
    }

    unsafe extern "system" fn procedure(
        card: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        events: usize,
    ) -> LRESULT {
        let events = events as *mut mpsc::UnboundedSender<Pointer>;
        let low = |value: usize| i32::from(value as u16 as i16);
        let (x, y) = (low(lparam.0 as usize), low(lparam.0 as usize >> 16));
        let event = match message {
            WM_MOUSEACTIVATE => return LRESULT(MA_NOACTIVATE as isize),
            WM_MOUSEMOVE => Some(Pointer::Move { x, y }),
            WM_LBUTTONDOWN | WM_LBUTTONDBLCLK => Some(Pointer::Down { x, y }),
            WM_LBUTTONUP => Some(Pointer::Up { x, y }),
            WM_MOUSELEAVE => Some(Pointer::Leave),
            WM_MOUSEWHEEL => Some(Pointer::Wheel {
                notches: f64::from(low(wparam.0 >> 16)) / f64::from(WHEEL_DELTA),
            }),
            WM_NCDESTROY => {
                let _ = RemoveWindowSubclass(card, Some(procedure), SUBCLASS_ID);
                drop(Box::from_raw(events));
                None
            }
            _ => None,
        };
        if let Some(event) = event {
            // Nobody receiving: the window is on its way out
            let _ = (*events).send(event);
        }
        DefSubclassProc(card, message, wparam, lparam)
    }
}

/// Physical pixels
#[derive(Clone, Copy, Debug, PartialEq)]
struct Area {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

impl Area {
    fn right(&self) -> i32 {
        self.x + self.width
    }
    fn bottom(&self) -> i32 {
        self.y + self.height
    }
    fn contains(&self, x: i32, y: i32) -> bool {
        (self.x..self.right()).contains(&x) && (self.y..self.bottom()).contains(&y)
    }
}

/// Where the card goes: the bottom right corner of the work area
fn card_area(work: Area, width: i32, height: i32, margin: i32) -> Area {
    let width = width.min(work.width - 2 * margin);
    let height = height.min((f64::from(work.height) * CARD_MAX_HEIGHT_SHARE) as i32);
    Area {
        x: work.right() - margin - width,
        y: work.bottom() - margin - height,
        width,
        height,
    }
}

/// Returns the height it gave the card, in logical pixels
fn place(app: &AppHandle, window: &WebviewWindow, height: f64) -> tauri::Result<Option<f64>> {
    let tray = app
        .tray_by_id(TRAY_ID)
        .and_then(|tray| tray.rect().ok().flatten())
        .map(|rect| {
            let position = rect.position.to_physical::<i32>(1.0);
            let size = rect.size.to_physical::<i32>(1.0);
            Area {
                x: position.x,
                y: position.y,
                width: size.width,
                height: size.height,
            }
        });
    let on_tray = |monitor: &tauri::Monitor| {
        let (position, size) = (monitor.position(), monitor.size());
        let area = Area {
            x: position.x,
            y: position.y,
            width: size.width as i32,
            height: size.height as i32,
        };
        tray.is_some_and(|t| area.contains(t.x + t.width / 2, t.y + t.height / 2))
    };
    let monitor = match app.available_monitors()?.into_iter().find(on_tray) {
        Some(monitor) => Some(monitor),
        None => app.primary_monitor()?,
    };
    let Some(monitor) = monitor else {
        return Ok(None);
    };
    let scale = monitor.scale_factor();
    let pixels = |logical: f64| (logical * scale).round() as i32;
    let work = monitor.work_area();
    let area = card_area(
        Area {
            x: work.position.x,
            y: work.position.y,
            width: work.size.width as i32,
            height: work.size.height as i32,
        },
        pixels(CARD_WIDTH),
        (height * scale).ceil() as i32,
        pixels(CARD_MARGIN),
    );
    // A window without decorations still has an invisible frame around what
    // is seen; it is placed by its outer corner
    let (inner, outer) = (window.inner_position()?, window.outer_position()?);
    window.set_position(PhysicalPosition::new(
        area.x - (inner.x - outer.x),
        area.y - (inner.y - outer.y),
    ))?;
    // After moving: on a screen of another scale, moving resizes it
    window.set_size(PhysicalSize::new(area.width as u32, area.height as u32))?;
    Ok(Some(f64::from(area.height) / scale))
}

/// Draws the tray icon anew: for the recordings waiting by now, and for
/// `recording` if that has changed. The icon and its tooltip are both tried,
/// and what fails is logged; the first error is returned.
fn mark_tray(
    app: &AppHandle,
    pending: &PendingCard,
    recording: Option<bool>,
) -> Result<(), String> {
    let mut is_recording = pending
        .recording
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    if let Some(recording) = recording {
        *is_recording = recording;
    }
    let waiting = pending.lock().items.len();
    let logged = |what: &str, result: Result<(), String>| {
        result.map_err(|e| {
            let message = format!("could not set the tray {what}: {e}");
            log::warn!("Pending card: {}", message);
            message
        })
    };
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return logged("icon", Err("there is no tray icon".to_string()));
    };
    let icon = match app.default_window_icon() {
        Some(icon) => {
            let (width, height) = (icon.width(), icon.height());
            let rgba = tray_picture(icon.rgba(), width, height, *is_recording, waiting);
            tray.set_icon(Some(Image::new_owned(rgba, width, height)))
                .map_err(|e| e.to_string())
        }
        None => Err("the app has no icon to draw on".to_string()),
    };
    let icon = logged("icon", icon);
    let tooltip = tray
        .set_tooltip(Some(tray_tooltip(*is_recording, waiting)))
        .map_err(|e| e.to_string());
    icon.and(logged("tooltip", tooltip))
}

fn tray_tooltip(recording: bool, waiting: usize) -> String {
    let waits = format!("{waiting} kayıt bekliyor");
    match (recording, waiting) {
        (false, 0) => "Whispering".to_string(),
        (false, _) => format!("Whispering: {waits}"),
        (true, 0) => "Whispering: kayıt sürüyor".to_string(),
        (true, _) => format!("Whispering: kayıt sürüyor, {waits}"),
    }
}

/// The app's icon: on red while recording, with the dot while anything waits
fn tray_picture(rgba: &[u8], width: u32, height: u32, recording: bool, waiting: usize) -> Vec<u8> {
    let picture = if recording {
        on_red(rgba, width, height)
    } else {
        rgba.to_vec()
    };
    if waiting == 0 {
        picture
    } else {
        with_dot(&picture, width, height)
    }
}

/// The icon on a red square with round corners
fn on_red(rgba: &[u8], width: u32, height: u32) -> Vec<u8> {
    let mut out = rgba.to_vec();
    let (w, h) = (width as f32, height as f32);
    let radius = w.min(h) * 0.22;
    for (i, pixel) in out.chunks_exact_mut(4).enumerate() {
        let x = (i as u32 % width) as f32 + 0.5;
        let y = (i as u32 / width) as f32 + 0.5;
        // How far into a corner, past where its curve starts
        let dx = (radius - x).max(x - (w - radius)).max(0.0);
        let dy = (radius - y).max(y - (h - radius)).max(0.0);
        let cover = (radius - dx.hypot(dy) + 0.5).clamp(0.0, 1.0);
        let icon = f32::from(pixel[3]) / 255.0;
        let red = cover * (1.0 - icon);
        let alpha = icon + red;
        if alpha > 0.0 {
            for (channel, color) in pixel.iter_mut().zip(RECORDING_COLOR) {
                let mixed = f32::from(*channel) * icon + f32::from(color) * red;
                *channel = (mixed / alpha).round() as u8;
            }
        }
        pixel[3] = (alpha * 255.0).round() as u8;
    }
    out
}

/// The icon with an orange dot in its lower right corner, set off from the
/// picture by a clear ring
fn with_dot(rgba: &[u8], width: u32, height: u32) -> Vec<u8> {
    let mut out = rgba.to_vec();
    let side = width.min(height) as f32;
    let radius = side * 0.27;
    let ring = side * 0.07;
    let (cx, cy) = (width as f32 - radius, height as f32 - radius);
    for (i, pixel) in out.chunks_exact_mut(4).enumerate() {
        let x = (i as u32 % width) as f32 + 0.5;
        let y = (i as u32 / width) as f32 + 0.5;
        let distance = ((x - cx).powi(2) + (y - cy).powi(2)).sqrt();
        // How much of the pixel a circle covers, for smooth edges
        let cover = |r: f32| (r - distance + 0.5).clamp(0.0, 1.0);
        let kept = f32::from(pixel[3]) / 255.0 * (1.0 - cover(radius + ring));
        let dot = cover(radius);
        let alpha = dot + kept * (1.0 - dot);
        if alpha > 0.0 {
            for (channel, color) in pixel.iter_mut().zip(DOT_COLOR) {
                let mixed = f32::from(color) * dot + f32::from(*channel) * kept * (1.0 - dot);
                *channel = (mixed / alpha).round() as u8;
            }
        }
        pixel[3] = (alpha * 255.0).round() as u8;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tauri::async_runtime::{block_on, spawn};

    fn item(id: &str) -> PendingRecording {
        PendingRecording {
            recording_id: id.to_string(),
            title: String::new(),
            length: String::new(),
            sent_length: None,
            reason: String::new(),
            send_hint: String::new(),
            retry: false,
            basis: String::new(),
            error: None,
        }
    }

    fn card(timeout_ms: u64) -> Arc<PendingCard> {
        let timeout = Duration::from_millis(timeout_ms);
        Arc::new(PendingCard::with_timeouts(timeout, timeout))
    }

    /// A new list with the card asked for; the revision to wait for
    fn ask(card: &PendingCard, items: Vec<PendingRecording>) -> u64 {
        let newest = items[0].recording_id.clone();
        card.set(items);
        card.reveal(&newest).unwrap().revision
    }

    /// The page draws the current list and the window comes up
    fn draw_and_show(card: &PendingCard, revision: u64) {
        card.draw(revision, 100.0);
        if let Some(drawn) = card.to_show() {
            card.shown(drawn);
        }
    }

    async fn sleep(ms: u64) {
        tokio::time::sleep(Duration::from_millis(ms)).await;
    }

    #[test]
    fn a_shown_list_ends_the_wait() {
        block_on(async {
            let card = card(2000);
            let revision = ask(&card, vec![item("a")]);
            let waiting = spawn({
                let card = card.clone();
                async move { card.wait(revision).await }
            });
            sleep(20).await;
            assert!(!waiting.inner().is_finished());
            draw_and_show(&card, revision);
            assert_eq!(waiting.await.unwrap(), Ok(()));
        });
    }

    #[test]
    fn a_newer_list_on_screen_ends_the_older_wait() {
        block_on(async {
            let card = card(2000);
            let first = ask(&card, vec![item("a")]);
            let second = ask(&card, vec![item("b"), item("a")]);
            // The older list's drawing arrives late and doesn't count
            draw_and_show(&card, first);
            assert_eq!(card.to_show(), None);
            draw_and_show(&card, second);
            assert_eq!(card.wait(first).await, Ok(()));
            assert_eq!(card.wait(second).await, Ok(()));
        });
    }

    #[test]
    fn an_older_wait_running_out_leaves_the_newer_card_alone() {
        block_on(async {
            let card = card(200);
            let first = ask(&card, vec![item("a")]);
            let older = spawn({
                let card = card.clone();
                async move { card.wait(first).await }
            });
            sleep(130).await;
            let second = ask(&card, vec![item("b"), item("a")]);
            // Past the first one's time, within the second one's
            sleep(130).await;
            assert!(!older.inner().is_finished());
            assert!(card.lock().open && !card.lock().broken);
            draw_and_show(&card, second);
            assert_eq!(older.await.unwrap(), Ok(()));
        });
    }

    #[test]
    fn a_card_never_drawn_fails_every_wait_and_is_replaced() {
        block_on(async {
            let card = card(60);
            let first = ask(&card, vec![item("a")]);
            let second = ask(&card, vec![item("b"), item("a")]);
            assert!(card.wait(second).await.is_err());
            assert!(card.wait(first).await.is_err());
            assert!(card.lock().broken && !card.lock().open);
            // Drawn after all: no longer wanted on screen
            card.draw(second, 100.0);
            assert_eq!(card.to_show(), None);
            // The next recording tries again
            card.lock().broken = false;
            let third = ask(&card, vec![item("c")]);
            draw_and_show(&card, third);
            assert_eq!(card.wait(third).await, Ok(()));
        });
    }

    #[test]
    fn closing_or_emptying_ends_the_wait_without_an_error() {
        block_on(async {
            let card = card(2000);
            let revision = ask(&card, vec![item("a")]);
            card.close();
            assert_eq!(card.wait(revision).await, Ok(()));

            let revision = ask(&card, vec![item("b")]);
            card.set(vec![]);
            assert_eq!(card.wait(revision).await, Ok(()));
            assert!(!card.lock().open);
        });
    }

    #[test]
    fn a_closed_card_stays_closed_until_asked_for() {
        block_on(async {
            let card = card(2000);
            let revision = ask(&card, vec![item("a"), item("b")]);
            draw_and_show(&card, revision);
            card.close();
            // The list changes and is drawn, but nobody asked for the card
            let revision = card.set(vec![item("a")]).revision;
            card.draw(revision, 80.0);
            assert_eq!(card.to_show(), None);
            // From the tray
            let revision = card.reopen().revision;
            draw_and_show(&card, revision);
            assert_eq!(card.wait(revision).await, Ok(()));
            assert!(card.lock().open);
        });
    }

    #[test]
    fn a_reopened_card_that_does_not_come_up_is_noticed() {
        block_on(async {
            let card = card(60);
            let revision = ask(&card, vec![item("a")]);
            draw_and_show(&card, revision);
            card.close();
            let revision = card.reopen().revision;
            assert!(card.wait(revision).await.is_err());
        });
    }

    #[test]
    fn closing_while_the_window_comes_up_wins() {
        let card = card(2000);
        let revision = ask(&card, vec![item("a")]);
        card.draw(revision, 100.0);
        let drawn = card.to_show().unwrap();
        card.close();
        assert!(!card.shown(drawn));
    }

    fn with_hint(id: &str, send_hint: &str) -> PendingRecording {
        PendingRecording {
            send_hint: send_hint.to_string(),
            ..item(id)
        }
    }

    fn failed(id: &str) -> PendingRecording {
        PendingRecording {
            error: Some("no network".to_string()),
            ..item(id)
        }
    }

    #[test]
    fn a_choice_counts_once_and_only_on_the_current_list() {
        let card = card(2000);
        let old = ask(&card, vec![item("a")]);
        let current = card.set(vec![item("a"), item("b")]).revision;
        assert!(card.choose("a", old).is_err());
        assert!(card.choose("x", current).is_err());
        let (choice, ..) = card.choose("a", current).unwrap();
        assert!(card.choose("a", current).is_err());
        assert!(card.accept(choice));
        assert!(!card.accept(choice));
    }

    #[test]
    fn an_unanswered_choice_is_taken_back_for_good() {
        block_on(async {
            let card = card(40);
            let revision = ask(&card, vec![item("a")]);
            // "Send" gets no answer, then the user picks "don't send"
            let (send, _, answered) = card.choose("a", revision).unwrap();
            assert!(card.answer(send, answered).await.is_err());
            assert!(card.lock().list().chosen.is_empty());
            let (decline, _, answered) = card.choose("a", revision).unwrap();
            // The main window wakes up and finds both: only the last counts
            assert!(!card.accept(send));
            assert!(card.accept(decline));
            assert_eq!(card.answer(decline, answered).await, Ok(()));
        });
    }

    #[test]
    fn another_recording_coming_in_leaves_a_choice_alone() {
        block_on(async {
            let card = card(2000);
            let revision = ask(&card, vec![item("a")]);
            let (choice, _, answered) = card.choose("a", revision).unwrap();
            card.set(vec![item("b"), item("a")]);
            let list = card.reveal("b").unwrap();
            assert_eq!(list.chosen, ["a"]);
            assert!(card.choose("a", list.revision).is_err());
            assert!(card.accept(choice));
            assert_eq!(card.answer(choice, answered).await, Ok(()));
            // Nor is an accepted one offered again before it is under way
            let list = card.set(vec![item("a")]);
            assert_eq!(list.chosen, ["a"]);
            assert!(card.choose("a", list.revision).is_err());
        });
    }

    #[test]
    fn a_choice_falls_with_what_it_was_about() {
        block_on(async {
            let card = card(2000);
            // Gone from the list
            let revision = ask(&card, vec![item("a"), item("b")]);
            let (choice, _, answered) = card.choose("a", revision).unwrap();
            card.set(vec![item("b")]);
            assert!(!card.accept(choice));
            assert!(card.answer(choice, answered).await.is_err());

            // Something else would be sent now
            let shown = with_hint("a", "12 min to send");
            let revision = card.set(vec![shown]).revision;
            let (choice, _, answered) = card.choose("a", revision).unwrap();
            let list = card.set(vec![with_hint("a", "20 min to send")]);
            assert!(!card.accept(choice));
            assert!(card.answer(choice, answered).await.is_err());
            // and can be decided about afresh
            assert!(list.chosen.is_empty());
            assert!(card.choose("a", list.revision).is_ok());
        });
    }

    /// 749.6 s and 750.4 s both read "12 dk 30 sn"
    #[test]
    fn a_choice_falls_when_only_its_basis_changes() {
        block_on(async {
            let on = |basis: &str| PendingRecording {
                basis: basis.to_string(),
                ..with_hint("a", "12 dk 30 sn")
            };
            let card = card(2000);
            let revision = ask(&card, vec![on("749.6")]);
            let (choice, basis, answered) = card.choose("a", revision).unwrap();
            assert_eq!(basis, "749.6");
            let list = card.set(vec![on("750.4")]);
            assert!(!card.accept(choice));
            assert!(card.answer(choice, answered).await.is_err());
            let (_, basis, _) = card.choose("a", list.revision).unwrap();
            assert_eq!(basis, "750.4");
        });
    }

    #[test]
    fn a_recording_back_after_a_failed_send_can_be_chosen_again() {
        let card = card(2000);
        let revision = ask(&card, vec![item("a")]);
        let (choice, ..) = card.choose("a", revision).unwrap();
        assert!(card.accept(choice));
        // Off the list while it is sent
        card.set(vec![]);
        let revision = card.set(vec![failed("a")]).revision;
        assert!(card.choose("a", revision).is_ok());
    }

    #[test]
    fn the_card_is_not_opened_for_a_recording_no_longer_waiting() {
        block_on(async {
            let card = card(2000);
            let revision = ask(&card, vec![item("a"), item("b")]);
            draw_and_show(&card, revision);
            card.close();
            // "c" came and went before the card was asked for
            card.set(vec![item("c"), item("a"), item("b")]);
            let revision = card.set(vec![item("a"), item("b")]).revision;
            assert!(card.reveal("c").is_none());
            assert!(!card.lock().open);
            assert_eq!(card.lock().revision, revision);
            // and a list that empties leaves nothing to open
            card.set(vec![]);
            assert!(card.reveal("a").is_none());
        });
    }

    #[test]
    fn a_list_coming_in_while_the_card_comes_up_keeps_the_wait() {
        block_on(async {
            let card = card(2000);
            let revision = ask(&card, vec![item("a")]);
            let waiting = spawn({
                let card = card.clone();
                async move { card.wait(revision).await }
            });
            let newer = card.set(vec![failed("b"), item("a")]).revision;
            sleep(20).await;
            assert!(!waiting.inner().is_finished());
            assert!(card.lock().open);
            draw_and_show(&card, newer);
            assert_eq!(waiting.await.unwrap(), Ok(()));
        });
    }

    #[test]
    fn an_accepted_choice_nothing_came_of_does_not_block_for_good() {
        block_on(async {
            let card = card(40);
            let revision = ask(&card, vec![item("a")]);
            let (choice, ..) = card.choose("a", revision).unwrap();
            assert!(card.accept(choice));
            assert_eq!(card.reopen().chosen, ["a"]);
            sleep(60).await;
            let list = card.reopen();
            assert!(list.chosen.is_empty());
            assert!(card.choose("a", list.revision).is_ok());
        });
    }

    /// Accepting right as the time runs out: the card and the main window
    /// must come to the same answer
    #[test]
    fn accepting_and_giving_up_never_both_happen() {
        block_on(async {
            let (mut accepted, mut given_up) = (0, 0);
            for round in 0..400u64 {
                let card = card(2);
                let revision = ask(&card, vec![item("a")]);
                let (choice, _, answered) = card.choose("a", revision).unwrap();
                let main_window = std::thread::spawn({
                    let card = card.clone();
                    move || {
                        std::thread::sleep(Duration::from_micros(round * 50));
                        card.accept(choice)
                    }
                });
                let told = card.answer(choice, answered).await.is_ok();
                let acts = main_window.join().unwrap();
                assert_eq!(told, acts, "round {round}");
                if acts {
                    accepted += 1;
                } else {
                    given_up += 1;
                }
            }
            println!("accepted {accepted}, given up {given_up}");
            assert!(accepted > 0 && given_up > 0);
        });
    }

    const WORK: Area = Area {
        x: 0,
        y: 0,
        width: 2880,
        height: 1704,
    };

    #[test]
    fn a_recording_reaches_the_page_as_the_main_window_wrote_it() {
        // As `pendingItems` in pending-card-items.ts makes them
        let trimmed = serde_json::json!({
            "recordingId": "a", "title": "10:12", "length": "3", "sentLength": "<1",
            "reason": "konuşma %3", "sendHint": "→ ElevenLabs", "retry": false, "basis": "b",
        });
        let failed = serde_json::json!({
            "recordingId": "a", "title": "12 Ara", "length": "2", "reason": "yalnız mik. <1",
            "sendHint": "Çift ücret riski", "retry": true, "basis": "b",
            "error": "bağlantı koptu",
        });
        for item in [trimmed, failed] {
            let read: PendingRecording = serde_json::from_value(item.clone()).unwrap();
            assert_eq!(serde_json::to_value(read).unwrap(), item);
        }
        // The page can't draw a line without it
        let no_length = serde_json::json!({
            "recordingId": "a", "title": "10:12", "reason": "", "sendHint": "", "basis": "b",
        });
        assert!(serde_json::from_value::<PendingRecording>(no_length).is_err());
    }

    #[test]
    fn the_card_sits_in_the_corner() {
        let area = card_area(WORK, 520, 200, 16);
        assert_eq!((area.right(), area.bottom()), (2864, 1688));
        assert_eq!((area.width, area.height), (520, 200));
    }

    #[test]
    fn the_card_stays_inside_the_work_area() {
        // A long list and a narrow screen
        assert_eq!(card_area(WORK, 520, 9000, 16).height, 1022);
        let narrow = Area { width: 500, ..WORK };
        let area = card_area(narrow, 520, 200, 16);
        assert_eq!((area.x, area.width), (16, 468));
    }

    #[test]
    fn the_card_goes_to_a_second_screen_left_of_the_first() {
        let left = Area {
            x: -1920,
            y: 200,
            width: 1920,
            height: 1032,
        };
        let area = card_area(left, 260, 100, 8);
        assert_eq!((area.right(), area.bottom()), (-8, 1224));
    }

    #[test]
    fn the_dot_covers_only_the_corner() {
        let blue = [0u8, 0, 255, 255].repeat(32 * 32);
        let marked = with_dot(&blue, 32, 32);
        let at =
            |x: usize, y: usize| <[u8; 4]>::try_from(&marked[(y * 32 + x) * 4..][..4]).unwrap();
        assert_eq!(marked.len(), blue.len());
        assert_eq!(at(0, 0), [0, 0, 255, 255]);
        assert_eq!(at(10, 10), [0, 0, 255, 255]);
        assert_eq!(at(23, 23), [0xFF, 0x8C, 0, 255]);
        // The ring around it is clear
        assert_eq!(at(13, 23)[3], 0);
        // On an empty icon only the dot shows
        let marked = with_dot(&[0; 32 * 32 * 4], 32, 32);
        assert_eq!(marked[3], 0);
        assert_eq!(marked[(23 * 32 + 23) * 4 + 3], 255);
    }

    #[test]
    fn recording_puts_the_icon_on_red_and_the_dot_stays_its_own() {
        // Blue in the middle, clear around it
        let mut icon = vec![0u8; 32 * 32 * 4];
        for y in 10..20 {
            for x in 10..20 {
                icon[(y * 32 + x) * 4..][..4].copy_from_slice(&[0, 0, 255, 255]);
            }
        }
        let (red, orange, blue) = (
            [0xD9, 0x1E, 0x18, 255],
            [0xFF, 0x8C, 0, 255],
            [0, 0, 255, 255],
        );
        let picture = |recording, waiting| tray_picture(&icon, 32, 32, recording, waiting);
        let at = |rgba: &[u8], x: usize, y: usize| {
            <[u8; 4]>::try_from(&rgba[(y * 32 + x) * 4..][..4]).unwrap()
        };
        assert_eq!(picture(false, 0), icon);
        let recording = picture(true, 0);
        assert_eq!(at(&recording, 0, 0)[3], 0, "round corners");
        assert_eq!((at(&recording, 16, 1), at(&recording, 23, 23)), (red, red));
        assert_eq!(at(&recording, 12, 12), blue);
        let both = picture(true, 2);
        assert_eq!((at(&both, 16, 1), at(&both, 23, 23)), (red, orange));
        assert_eq!(at(&both, 12, 12), blue);
        // Only the dot goes with the last one waiting, and only the red with
        // the recording
        assert_eq!(picture(true, 0), recording);
        assert_eq!(at(&picture(false, 2), 16, 1)[3], 0);
        assert_eq!(at(&picture(false, 2), 23, 23), orange);
    }

    #[test]
    fn the_tooltip_says_both() {
        assert_eq!(tray_tooltip(false, 0), "Whispering");
        assert_eq!(tray_tooltip(false, 2), "Whispering: 2 kayıt bekliyor");
        assert_eq!(tray_tooltip(true, 0), "Whispering: kayıt sürüyor");
        assert_eq!(
            tray_tooltip(true, 1),
            "Whispering: kayıt sürüyor, 1 kayıt bekliyor"
        );
    }
}
