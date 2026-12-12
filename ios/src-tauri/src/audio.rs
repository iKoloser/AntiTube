//! Sesión de audio de iOS en modo «reproducción»: la música sigue con la
//! pantalla bloqueada o con la app en segundo plano (con UIBackgroundModes=audio)
//! y no se silencia con el interruptor de silencio.

#[cfg(target_os = "ios")]
pub fn configure() {
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2::msg_send;

    // AVFoundation lo carga WebKit; si no estuviera, simplemente no se hace nada.
    let (Some(session_class), Some(string_class)) = (AnyClass::get(c"AVAudioSession"), AnyClass::get(c"NSString")) else {
        return;
    };
    unsafe {
        let session: *mut AnyObject = msg_send![session_class, sharedInstance];
        if session.is_null() {
            return;
        }
        // Valor de la constante AVAudioSessionCategoryPlayback.
        let category: *mut AnyObject = msg_send![string_class, stringWithUTF8String: c"AVAudioSessionCategoryPlayback".as_ptr()];
        let no_error: *mut *mut AnyObject = std::ptr::null_mut();
        let _: bool = msg_send![session, setCategory: category, error: no_error];
        let _: bool = msg_send![session, setActive: true, error: no_error];
    }
}

#[cfg(not(target_os = "ios"))]
pub fn configure() {}
