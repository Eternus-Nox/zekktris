//! What `frame.rs` says about Linux.
//!
//! Chromium calls back in the middle of what it is asked to do. So nothing goes on to the program from within such a
//! call: it is put down, and the program hears of it in its next turn (`event_loop::nudge`).

mod small;

pub mod dpi {
    #[derive(Clone, Copy)]
    pub struct LogicalSize<T> {
        pub width: T,
        pub height: T,
    }

    impl<T> LogicalSize<T> {
        pub fn new(width: T, height: T) -> Self {
            LogicalSize { width, height }
        }
    }
}

pub mod event {
    use super::window::WindowId;

    pub enum Event<T> {
        NewEvents(StartCause),
        WindowEvent { window_id: WindowId, event: WindowEvent },
        UserEvent(T),
        /// Everything that waited has been heard.
        MainEventsCleared,
        LoopDestroyed,
    }

    pub enum StartCause {
        Init,
        /// Something has happened, or it is time.
        Poll,
    }

    pub enum WindowEvent {
        CloseRequested,
    }
}

pub mod event_loop {
    use super::event::{Event, StartCause, WindowEvent};
    use super::window::{MonitorHandle, WindowId};
    use cef::*;
    use std::cell::{Cell, RefCell};
    use std::collections::VecDeque;
    use std::marker::PhantomData;
    use std::rc::Rc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::{self, Receiver, TryRecvError};
    use std::sync::{Arc, Mutex, PoisonError};
    use std::time::{Duration, Instant};
    use std::{fmt, process, thread};

    /// How long the windows and pages have for their end.
    const PATIENCE: Duration = Duration::from_secs(6);

    /// A turn is asked for and hasn't begun yet.
    static COMES: AtomicBool = AtomicBool::new(false);

    thread_local! {
        /// Chromium has started everything it needs.
        static READY: Cell<bool> = const { Cell::new(false) };
        /// The program. Nobody is there while it has its turn.
        static PROGRAM: RefCell<Option<Box<dyn FnMut()>>> = const { RefCell::new(None) };
        /// Windows that somebody wants to close.
        static ASKED: RefCell<Vec<WindowId>> = const { RefCell::new(Vec::new()) };
        /// How many windows and pages there are. Chromium may only end when there are none.
        static OPEN: Cell<usize> = const { Cell::new(0) };
        /// The number of the newest plan. The older ones don't count any more.
        static PLAN: Cell<u64> = const { Cell::new(0) };
    }

    wrap_task! {
        struct Turn;

        impl Task {
            fn execute(&self) {
                COMES.store(false, Ordering::SeqCst);
                turn();
            }
        }
    }

    wrap_task! {
        struct Planned {
            number: u64,
        }

        impl Task {
            fn execute(&self) {
                if self.number == PLAN.get() {
                    turn();
                }
            }
        }
    }

    wrap_task! {
        struct Enough;

        impl Task {
            /// A page or a window doesn't come to an end. What it has stored is written down by now.
            fn execute(&self) {
                process::exit(0);
            }
        }
    }

    wrap_task! {
        struct Later {
            what: Rc<Cell<Option<Box<dyn FnOnce()>>>>,
        }

        impl Task {
            fn execute(&self) {
                if let Some(what) = self.what.take() {
                    what();
                }
            }
        }
    }

    wrap_task! {
        struct FromAside {
            what: Arc<Mutex<Option<Box<dyn FnOnce() + Send>>>>,
        }

        impl Task {
            fn execute(&self) {
                let what = self.what.lock().unwrap_or_else(PoisonError::into_inner).take();
                if let Some(what) = what {
                    what();
                }
            }
        }
    }

    /// Does something after a while, or as soon as the call is over in which Chromium asked for it. What makes a page or
    /// takes one away may not happen within such a call.
    pub fn later(wait: Duration, what: impl FnOnce() + 'static) {
        let what: Box<dyn FnOnce()> = Box::new(what);
        post_delayed_task(ThreadId::UI, Some(&mut Later::new(Rc::new(Cell::new(Some(what))))), wait.as_millis() as i64);
    }

    /// The same from another thread. Only this one may ask anything of Chromium.
    pub fn on_main(what: impl FnOnce() + Send + 'static) {
        let what: Box<dyn FnOnce() + Send> = Box::new(what);
        post_task(ThreadId::UI, Some(&mut FromAside::new(Arc::new(Mutex::new(Some(what))))));
    }

    /// Works on another thread, and goes on here with what came of it.
    pub fn aside<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static, then: impl FnOnce(T) + 'static) {
        fn look<T: 'static>(done: Receiver<T>, then: impl FnOnce(T) + 'static) {
            later(Duration::from_millis(20), move || match done.try_recv() {
                Ok(it) => then(it),
                Err(TryRecvError::Empty) => look(done, then),
                Err(TryRecvError::Disconnected) => {}
            });
        }
        let (send, done) = mpsc::channel();
        thread::spawn(move || drop(send.send(work())));
        look(done, then);
    }

    fn turn() {
        match PROGRAM.take() {
            Some(mut program) => {
                program();
                PROGRAM.set(Some(program));
            }
            // Something that Chromium shows waits in the middle of a turn. The program goes on when that is over.
            None => plan(Duration::from_millis(50)),
        }
    }

    fn plan(wait: Duration) {
        let number = PLAN.get() + 1;
        PLAN.set(number);
        // A moment more, or it would come just before its time and have to come again.
        let wait = wait.as_millis().min(3_600_000) as i64 + 1;
        post_delayed_task(ThreadId::UI, Some(&mut Planned::new(number)), wait);
    }

    /// Asks for another turn of the program, from any thread.
    pub fn nudge() {
        if !COMES.swap(true, Ordering::SeqCst) && post_task(ThreadId::UI, Some(&mut Turn::new())) == 0 {
            // Chromium isn't there yet. Its first turn comes by itself.
            COMES.store(false, Ordering::SeqCst);
        }
    }

    /// Chromium says so once, as soon as it can make windows.
    pub fn is_ready() {
        READY.set(true);
        nudge();
    }

    pub fn close_asked(window: WindowId) {
        ASKED.with_borrow_mut(|all| all.push(window));
        nudge();
    }

    /// Something that has to go before Chromium can end: a window, or a page.
    pub struct Open(PhantomData<*const ()>);

    impl Open {
        pub fn new() -> Open {
            OPEN.set(OPEN.get() + 1);
            Open(PhantomData)
        }
    }

    impl Drop for Open {
        fn drop(&mut self) {
            OPEN.set(OPEN.get() - 1);
            nudge();
        }
    }

    pub enum ControlFlow {
        Exit,
        WaitUntil(Instant),
    }

    /// The loop is over, and nobody hears any more.
    pub struct EventLoopClosed;

    impl fmt::Debug for EventLoopClosed {
        fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
            f.write_str("the loop is over")
        }
    }

    type Told<T> = Arc<Mutex<VecDeque<T>>>;

    pub struct EventLoopBuilder<T>(PhantomData<T>);

    impl<T: 'static> EventLoopBuilder<T> {
        pub fn with_user_event() -> Self {
            EventLoopBuilder(PhantomData)
        }

        pub fn build(&mut self) -> EventLoop<T> {
            EventLoop { told: Told::default(), target: EventLoopWindowTarget(PhantomData) }
        }
    }

    pub struct EventLoop<T> {
        told: Told<T>,
        target: EventLoopWindowTarget<T>,
    }

    impl<T: 'static> EventLoop<T> {
        pub fn create_proxy(&self) -> EventLoopProxy<T> {
            EventLoopProxy { told: self.told.clone() }
        }

        /// Never comes back, as tao's.
        pub fn run(self, on: impl FnMut(Event<T>, &EventLoopWindowTarget<T>, &mut ControlFlow) + 'static) -> ! {
            let EventLoop { told, target } = self;
            let (mut on, mut begins) = (Some(on), true);
            PROGRAM.set(Some(Box::new(move || {
                if !READY.get() {
                    return;
                }
                let Some(program) = &mut on else { return end_if_empty() };
                let cause = if begins { StartCause::Init } else { StartCause::Poll };
                begins = false;
                if let ControlFlow::WaitUntil(at) = one_turn(program, cause, &told, &target) {
                    return plan(at.saturating_duration_since(Instant::now()));
                }
                // With it go its pages and windows. Each page may still say goodbye.
                on = None;
                post_delayed_task(ThreadId::UI, Some(&mut Enough::new()), PATIENCE.as_millis() as i64);
                end_if_empty();
            })));
            nudge();
            run_message_loop();
            shutdown();
            process::exit(0)
        }
    }

    fn one_turn<T>(
        on: &mut impl FnMut(Event<T>, &EventLoopWindowTarget<T>, &mut ControlFlow),
        cause: StartCause,
        told: &Told<T>,
        target: &EventLoopWindowTarget<T>,
    ) -> ControlFlow {
        let mut flow = ControlFlow::WaitUntil(Instant::now());
        on(Event::NewEvents(cause), target, &mut flow);
        for window_id in ASKED.take() {
            on(Event::WindowEvent { window_id, event: WindowEvent::CloseRequested }, target, &mut flow);
        }
        // What is told in the meantime gets the next turn, so that everything else has one, too.
        let waiting = std::mem::take(&mut *told.lock().unwrap_or_else(PoisonError::into_inner));
        for what in waiting {
            on(Event::UserEvent(what), target, &mut flow);
        }
        on(Event::MainEventsCleared, target, &mut flow);
        if matches!(flow, ControlFlow::Exit) {
            on(Event::LoopDestroyed, target, &mut flow);
        }
        flow
    }

    fn end_if_empty() {
        if OPEN.get() == 0 {
            quit_message_loop();
        }
    }

    /// Tells the program something, from any thread.
    pub struct EventLoopProxy<T> {
        told: Told<T>,
    }

    impl<T> Clone for EventLoopProxy<T> {
        fn clone(&self) -> Self {
            EventLoopProxy { told: self.told.clone() }
        }
    }

    impl<T> EventLoopProxy<T> {
        pub fn send_event(&self, what: T) -> Result<(), EventLoopClosed> {
            self.told.lock().map_err(|_| EventLoopClosed)?.push_back(what);
            nudge();
            Ok(())
        }
    }

    /// What windows are made for, and who knows the screens.
    pub struct EventLoopWindowTarget<T>(PhantomData<T>);

    impl<T> EventLoopWindowTarget<T> {
        pub fn available_monitors(&self) -> impl Iterator<Item = MonitorHandle> + use<T> {
            super::window::monitors()
        }
    }
}

pub mod window {
    use super::dpi::LogicalSize;
    use super::event_loop::{self, EventLoopWindowTarget, Open};
    use super::small::Small;
    use crate::system;
    use cef::*;
    use std::cell::{Cell, RefCell};
    use std::convert::Infallible;
    use std::mem;
    use std::os::raw::c_int;
    use std::rc::Rc;
    use std::time::Duration;

    pub type RGBA = (u8, u8, u8, u8);

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct WindowId(u64);

    /// As tao has them, with all that the other systems need.
    #[allow(dead_code)]
    pub enum Fullscreen {
        Borderless(Option<MonitorHandle>),
    }

    pub enum ProgressState {
        None,
        Normal,
        Indeterminate,
    }

    #[allow(dead_code)]
    pub struct ProgressBarState {
        pub state: Option<ProgressState>,
        /// Of a hundred.
        pub progress: Option<u64>,
        pub desktop_filename: Option<String>,
    }

    pub type MonitorHandle = Display;

    pub fn monitors() -> impl Iterator<Item = MonitorHandle> {
        let mut all = vec![None; display_get_count()];
        display_get_alls(Some(&mut all));
        all.into_iter().flatten()
    }

    /// Every window has the bar that its page draws, and no frame of the system's around it.
    #[derive(Clone)]
    pub struct WindowBuilder {
        size: Size,
        smallest: Size,
        title: String,
        background: u32,
        maximized: bool,
        resizable: bool,
        minimizable: bool,
        maximizable: bool,
        big: Option<Handle>,
    }

    impl WindowBuilder {
        pub fn new() -> Self {
            WindowBuilder {
                size: Size { width: 800, height: 600 },
                smallest: Size::default(),
                title: String::new(),
                background: 0xff00_0000,
                maximized: false,
                resizable: true,
                minimizable: true,
                maximizable: true,
                big: None,
            }
        }

        pub fn with_title(self, title: &str) -> Self {
            WindowBuilder { title: title.to_owned(), ..self }
        }

        pub fn with_inner_size(self, size: LogicalSize<f64>) -> Self {
            WindowBuilder { size: whole(size), ..self }
        }

        pub fn with_min_inner_size(self, size: LogicalSize<f64>) -> Self {
            WindowBuilder { smallest: whole(size), ..self }
        }

        pub fn with_maximized(self, maximized: bool) -> Self {
            WindowBuilder { maximized, ..self }
        }

        pub fn with_background_color(self, (red, green, blue, alpha): RGBA) -> Self {
            WindowBuilder { background: u32::from_be_bytes([alpha, red, green, blue]), ..self }
        }

        pub fn with_resizable(self, resizable: bool) -> Self {
            WindowBuilder { resizable, ..self }
        }

        pub fn with_minimizable(self, minimizable: bool) -> Self {
            WindowBuilder { minimizable, ..self }
        }

        pub fn with_maximizable(self, maximizable: bool) -> Self {
            WindowBuilder { maximizable, ..self }
        }

        /// It lies in front of the big one, and is done first.
        pub fn with_owner(self, big: &Handle) -> Self {
            WindowBuilder { big: Some(big.clone()), ..self }
        }

        /// A new window is always hidden here, and the keyboard goes to it only when it is asked to take it.
        pub fn with_visible(self, _: bool) -> Self {
            self
        }

        pub fn with_focused(self, _: bool) -> Self {
            self
        }

        pub fn build<T>(self, _: &EventLoopWindowTarget<T>) -> Result<Window, Infallible> {
            Ok(self.make())
        }

        /// Also for whoever has to do with the program's loop only from afar.
        pub fn make(self) -> Window {
            thread_local!(static SO_FAR: Cell<u64> = const { Cell::new(0) });
            SO_FAR.set(SO_FAR.get() + 1);
            let is = Handle(Rc::new(Is {
                id: WindowId(SO_FAR.get()),
                size: RefCell::new(self.size.clone()),
                wish: self,
                view: RefCell::default(),
                small: RefCell::default(),
                holds: RefCell::default(),
                bar: RefCell::default(),
                shown: Cell::new(false),
                goes: Cell::new(false),
                pages: Cell::new(0),
                open: RefCell::default(),
            }));
            if let Some(big) = &is.wish.big {
                big.holds.borrow_mut().push(is.clone());
            } else {
                is.open.replace(Some(Open::new()));
                window_create_top_level(Some(&mut Around::new(is.clone())));
            }
            Window { is }
        }
    }

    /// A text that belongs to Chromium from now on. In what goes back to it, the crate passes on only a text that isn't ours:
    /// of our own one nothing would arrive. Its copy is such a one, in the same memory.
    fn given_away(text: &str) -> CefString {
        let ours = CefString::from(text);
        let its = ours.clone();
        mem::forget(ours);
        its
    }

    fn whole(size: LogicalSize<f64>) -> Size {
        Size { width: size.width.round() as c_int, height: size.height.round() as c_int }
    }

    /// A window of the program. It closes when this goes.
    pub struct Window {
        is: Handle,
    }

    /// The same window for whoever has to do with it from elsewhere. It may be gone by then, and nothing happens.
    #[derive(Clone)]
    pub struct Handle(Rc<Is>);

    impl std::ops::Deref for Handle {
        type Target = Is;

        fn deref(&self) -> &Is {
            &self.0
        }
    }

    pub struct Is {
        id: WindowId,
        wish: WindowBuilder,
        size: RefCell<Size>,
        /// Chromium's window, for as long as it is there. A small one has none: it lies in the big one.
        view: RefCell<Option<cef::Window>>,
        small: RefCell<Option<Small>>,
        /// The small ones in this one. The last is in front.
        holds: RefCell<Vec<Handle>>,
        /// Where its page has the bar.
        bar: RefCell<Vec<DraggableRegion>>,
        shown: Cell<bool>,
        /// The program doesn't need it any more, so nobody is asked when it closes.
        goes: Cell<bool>,
        /// How many pages are in it. They go first.
        pages: Cell<usize>,
        open: RefCell<Option<Open>>,
    }

    impl Is {
        /// What Chromium's window says to something.
        pub fn on<A>(&self, what: impl FnOnce(&cef::Window) -> A) -> Option<A> {
            // It may go in the middle of this.
            let view = self.view.borrow().clone();
            view.as_ref().map(what)
        }

        fn is(&self, what: impl FnOnce(&cef::Window) -> c_int) -> bool {
            self.on(what).is_some_and(|is| is != 0)
        }

        pub fn put_in(&self, page: &BrowserView) {
            self.pages.set(self.pages.get() + 1);
            if let Some(big) = &self.wish.big {
                let small = big.on(|big| Small::new(big, page)).flatten();
                self.small.replace(small);
                self.lie_in_the_middle();
            } else {
                self.on(|view| view.add_child_view(Some(&mut View::from(page))));
            }
        }

        /// The last page takes the window with it, once nobody needs that any more.
        pub fn page_is_gone(&self) {
            self.pages.set(self.pages.get() - 1);
            self.close_if_empty();
        }

        pub fn goes(&self) -> bool {
            self.goes.get()
        }

        pub fn is_small(&self) -> bool {
            self.wish.big.is_some()
        }

        /// Nobody has to look at it while its page says goodbye.
        pub fn let_go(&self) {
            self.goes.set(true);
            self.hide();
            if let Some(big) = &self.wish.big {
                big.holds.borrow_mut().retain(|it| it.id != self.id);
                if let Some(small) = self.small.take() {
                    small.take_out();
                }
            }
        }

        fn close_if_empty(&self) {
            if self.goes.get() && self.pages.get() == 0 {
                self.on(ImplWindow::close);
            }
        }

        fn show(&self, is: bool) {
            self.shown.set(is);
            self.on(|view| if is { view.show() } else { view.hide() });
            if let Some(small) = self.small() {
                small.show(is);
            }
            if let Some(big) = &self.wish.big {
                big.can_be_taken();
            }
        }

        pub fn hide(&self) {
            self.show(false);
            if let Some(big) = self.wish.big.as_ref().filter(|big| !big.goes()) {
                big.give_the_keyboard();
            }
        }

        /// As long as a small one in it has the keyboard, Chromium says that the big one isn't in front.
        pub fn is_focused(&self) -> bool {
            self.is(ImplWindow::is_active) || self.front().and_then(|small| small.small()).is_some_and(|small| small.has_the_keyboard())
        }

        // ── What has to do with small windows ──

        fn small(&self) -> Option<Small> {
            self.small.borrow().clone()
        }

        /// The small window in front of everything else in this one.
        fn front(&self) -> Option<Handle> {
            self.holds.borrow().iter().rfind(|small| small.shown.get()).cloned()
        }

        #[cfg(feature = "stand-in")]
        pub fn place_of_the_front(&self) -> Option<Rect> {
            self.front()?.small().map(|small| small.place())
        }

        /// A small window lies in it, and has to be done first.
        pub fn is_covered(&self) -> bool {
            self.front().is_some()
        }

        /// To the page in front.
        pub fn give_the_keyboard(&self) {
            if let Some(small) = self.front() {
                small.small().inspect(Small::take_the_keyboard);
            } else if let Some(page) = self.on(|view| view.child_view_at(0)).flatten() {
                page.request_focus();
            }
        }

        fn lie_in_the_middle(&self) {
            let (Some(big), Some(small)) = (&self.wish.big, self.small()) else { return };
            if let Some(room) = big.on(ImplView::size) {
                small.put(&self.size.borrow(), &room);
                big.can_be_taken();
            }
        }

        /// Where the page of this window has its bar.
        pub fn has_its_bar(&self, bar: &[DraggableRegion]) {
            self.bar.replace(bar.to_vec());
            self.wish.big.as_deref().unwrap_or(self).can_be_taken();
        }

        /// People take hold of a window by its bar, and by that of a small one in it, too.
        fn can_be_taken(&self) {
            let mut all = self.bar.borrow().clone();
            for small in self.holds.borrow().iter().filter(|small| small.shown.get()) {
                let Some(at) = small.small().map(|small| small.place()) else { continue };
                let its = small.bar.borrow().clone().into_iter().map(|DraggableRegion { bounds, draggable }| DraggableRegion {
                    bounds: Rect { x: at.x + bounds.x, y: at.y + bounds.y, ..bounds },
                    draggable,
                });
                all.push(DraggableRegion { bounds: at.clone(), draggable: 0 });
                all.extend(its);
            }
            self.on(|view| view.set_draggable_regions(Some(&all)));
        }
    }

    impl Handle {
        /// Chromium gives the keyboard to the page of the big window whenever that comes to the front or is pressed. As long
        /// as a small one lies before it, that one gets it back.
        pub fn has_the_keyboard(&self) {
            if self.is_covered() {
                let is = self.clone();
                event_loop::later(Duration::ZERO, move || is.give_the_keyboard());
            }
        }

        /// The one that the desktop knows.
        pub fn outer(&self) -> Handle {
            self.wish.big.clone().unwrap_or_else(|| self.clone())
        }
    }

    impl PartialEq for Handle {
        fn eq(&self, other: &Handle) -> bool {
            self.id == other.id
        }
    }

    wrap_window_delegate! {
        struct Around {
            is: Handle,
        }

        impl ViewDelegate {
            fn preferred_size(&self, _view: Option<&mut View>) -> Size {
                self.is.wish.size.clone()
            }

            fn minimum_size(&self, _view: Option<&mut View>) -> Size {
                self.is.wish.smallest.clone()
            }
        }

        impl PanelDelegate {}

        // Whatever isn't answered here counts as a no.
        impl WindowDelegate {
            fn on_window_created(&self, window: Option<&mut cef::Window>) {
                let Some(window) = window else { return };
                window.set_title(Some(&self.is.wish.title.as_str().into()));
                window.set_background_color(self.is.wish.background);
                self.is.view.replace(Some(window.clone()));
            }

            fn on_window_destroyed(&self, _window: Option<&mut cef::Window>) {
                self.is.view.take();
                self.is.open.take();
            }

            fn on_window_activation_changed(&self, _window: Option<&mut cef::Window>, active: c_int) {
                event_loop::nudge();
                if active != 0 {
                    self.is.has_the_keyboard();
                }
            }

            fn on_window_bounds_changed(&self, _window: Option<&mut cef::Window>, _new_bounds: Option<&Rect>) {
                event_loop::nudge();
                let small_ones = self.is.holds.borrow().clone();
                event_loop::later(Duration::ZERO, move || small_ones.iter().for_each(|small| small.lie_in_the_middle()));
            }

            fn on_window_fullscreen_transition(&self, _window: Option<&mut cef::Window>, _is_completed: c_int) {
                event_loop::nudge();
            }

            fn initial_show_state(&self, _window: Option<&mut cef::Window>) -> ShowState {
                if self.is.wish.maximized { ShowState::MAXIMIZED } else { ShowState::NORMAL }
            }

            fn is_frameless(&self, _window: Option<&mut cef::Window>) -> c_int {
                1
            }

            fn can_resize(&self, _window: Option<&mut cef::Window>) -> c_int {
                self.is.wish.resizable.into()
            }

            fn can_maximize(&self, _window: Option<&mut cef::Window>) -> c_int {
                self.is.wish.maximizable.into()
            }

            fn can_minimize(&self, _window: Option<&mut cef::Window>) -> c_int {
                self.is.wish.minimizable.into()
            }

            /// If a small window lies in it, somebody who closes it means that one.
            fn can_close(&self, _window: Option<&mut cef::Window>) -> c_int {
                if !self.is.goes.get() && !system::closes_its_question(&self.is) {
                    event_loop::close_asked(self.is.front().map_or(self.is.id, |small| small.id));
                }
                self.is.goes.get().into()
            }

            /// Chromium's plain windows, without anything of a browser around the page.
            fn window_runtime_style(&self) -> RuntimeStyle {
                RuntimeStyle::ALLOY
            }

            /// By these the desktop knows which program it is, and finds its icon.
            fn linux_window_properties(&self, _window: Option<&mut cef::Window>, properties: Option<&mut LinuxWindowProperties>) -> c_int {
                let Some(properties) = properties else { return 0 };
                properties.wayland_app_id = given_away(&system::id());
                properties.wm_class_name = given_away(&system::id());
                properties.wm_class_class = given_away(crate::NAME);
                1
            }
        }
    }

    impl Window {
        pub fn handle(&self) -> Handle {
            self.is.clone()
        }

        pub fn id(&self) -> WindowId {
            self.is.id
        }

        pub fn set_visible(&self, visible: bool) {
            if visible { self.is.show(true) } else { self.is.hide() }
        }

        pub fn is_visible(&self) -> bool {
            self.is.shown.get()
        }

        /// Whoever wants it back brings it to the front, and nothing else is needed (system/linux.rs). Chromium's own way
        /// back would forget that it was maximized.
        pub fn set_minimized(&self, is: bool) {
            if is {
                self.is.on(ImplWindow::minimize);
            }
        }

        pub fn is_minimized(&self) -> bool {
            self.is.is(ImplWindow::is_minimized)
        }

        pub fn set_maximized(&self, is: bool) {
            if is {
                self.is.on(ImplWindow::maximize);
            } else if self.is_maximized() {
                self.is.on(ImplWindow::restore);
            }
        }

        pub fn is_maximized(&self) -> bool {
            self.is.is(ImplWindow::is_maximized)
        }

        pub fn set_fullscreen(&self, fills: Option<Fullscreen>) {
            self.is.on(|view| view.set_fullscreen(fills.is_some().into()));
        }

        pub fn fullscreen(&self) -> Option<Fullscreen> {
            self.is.is(ImplWindow::is_fullscreen).then_some(Fullscreen::Borderless(None))
        }

        pub fn is_focused(&self) -> bool {
            self.is.is_focused()
        }

        pub fn set_title(&self, title: &str) {
            self.is.on(|view| view.set_title(Some(&title.into())));
        }

        pub fn set_inner_size(&self, size: LogicalSize<f64>) {
            self.is.size.replace(whole(size));
            self.is.on(|view| view.set_size(Some(&whole(size))));
            self.is.lie_in_the_middle();
        }

        pub fn available_monitors(&self) -> impl Iterator<Item = MonitorHandle> {
            monitors()
        }

        pub fn set_progress_bar(&self, bar: ProgressBarState) {
            system::show_progress(match bar.state {
                None | Some(ProgressState::None) => None,
                // Nobody knows how long it takes, and the desktops have no picture for that.
                Some(ProgressState::Indeterminate) => Some(1.0),
                Some(ProgressState::Normal) => bar.progress.map(|of_a_hundred| of_a_hundred as f64 / 100.0),
            });
        }

        #[cfg(feature = "stand-in")]
        pub fn title(&self) -> String {
            self.is.on(|view| CefString::from(&view.title()).to_string()).unwrap_or_default()
        }
    }

    impl Drop for Window {
        fn drop(&mut self) {
            self.is.let_go();
            self.is.close_if_empty();
        }
    }
}
