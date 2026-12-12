//! Sesión de audio de iOS en modo «reproducción»: la música sigue con la
//! pantalla bloqueada o con la app en segundo plano (con UIBackgroundModes=audio)
//! y no se silencia con el interruptor de silencio.

#[cfg(target_os = "ios")]
pub fn configure() {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};

    #[link(name = "AVFoundation", kind = "framework")]
    extern "C" {
        static AVAudioSessionCategoryPlayback: *const AnyObject;
    }

    unsafe {
        let session: *mut AnyObject = msg_send![class!(AVAudioSession), sharedInstance];
        if session.is_null() {
            return;
        }
        let no_error: *mut *mut AnyObject = std::ptr::null_mut();
        let _: bool = msg_send![session, setCategory: AVAudioSessionCategoryPlayback, error: no_error];
        let _: bool = msg_send![session, setActive: true, error: no_error];
    }
}

#[cfg(not(target_os = "ios"))]
pub fn configure() {}
