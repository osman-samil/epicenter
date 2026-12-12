//! Tells the recording worker as soon as Windows adds, removes or switches an
//! audio device, so a newly connected output is captured right away instead
//! of at the next poll. The worker still polls, in case a notice is missed.

#[cfg(windows)]
mod imp {
    use std::sync::Arc;
    use windows::core::{implement, Result, PCWSTR};
    use windows::Win32::Foundation::PROPERTYKEY;
    use windows::Win32::Media::Audio::{
        EDataFlow, ERole, IMMDeviceEnumerator, IMMNotificationClient,
        IMMNotificationClient_Impl, MMDeviceEnumerator, DEVICE_STATE,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_APARTMENTTHREADED,
    };

    type Notify = Arc<dyn Fn() + Send + Sync>;

    /// Called by Windows on its own threads; it only passes the news on.
    #[implement(IMMNotificationClient)]
    struct Client {
        notify: Notify,
    }

    impl IMMNotificationClient_Impl for Client_Impl {
        fn OnDeviceStateChanged(&self, _: &PCWSTR, _: DEVICE_STATE) -> Result<()> {
            (self.notify)();
            Ok(())
        }

        fn OnDeviceAdded(&self, _: &PCWSTR) -> Result<()> {
            (self.notify)();
            Ok(())
        }

        fn OnDeviceRemoved(&self, _: &PCWSTR) -> Result<()> {
            (self.notify)();
            Ok(())
        }

        fn OnDefaultDeviceChanged(&self, _: EDataFlow, _: ERole, _: &PCWSTR) -> Result<()> {
            (self.notify)();
            Ok(())
        }

        // Fires for volume and other property changes, far too often to
        // matter here
        fn OnPropertyValueChanged(&self, _: &PCWSTR, _: &PROPERTYKEY) -> Result<()> {
            Ok(())
        }
    }

    /// Balances this thread's COM initialisation; declared last in
    /// `DeviceWatch`, so the COM objects are released before it runs.
    struct ComGuard(bool);

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    /// Registered for as long as it lives; drop it on the thread that
    /// started it.
    pub struct DeviceWatch {
        enumerator: IMMDeviceEnumerator,
        client: IMMNotificationClient,
        _com: ComGuard,
    }

    impl DeviceWatch {
        pub fn start(
            notify: impl Fn() + Send + Sync + 'static,
        ) -> std::result::Result<Self, String> {
            // Same apartment cpal uses on this thread, so its own
            // initialisation later just adds a reference
            let com = ComGuard(unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok());
            let enumerator: IMMDeviceEnumerator =
                unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
                    .map_err(|e| format!("Could not watch audio devices: {}", e))?;
            let client: IMMNotificationClient = Client {
                notify: Arc::new(notify),
            }
            .into();
            unsafe { enumerator.RegisterEndpointNotificationCallback(&client) }
                .map_err(|e| format!("Could not watch audio devices: {}", e))?;
            Ok(Self {
                enumerator,
                client,
                _com: com,
            })
        }
    }

    impl Drop for DeviceWatch {
        fn drop(&mut self) {
            unsafe {
                let _ = self
                    .enumerator
                    .UnregisterEndpointNotificationCallback(&self.client);
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    /// Device notices are only wired up on Windows; elsewhere polling does it.
    pub struct DeviceWatch;

    impl DeviceWatch {
        pub fn start(_notify: impl Fn() + Send + Sync + 'static) -> Result<Self, String> {
            Ok(Self)
        }
    }
}

pub use imp::DeviceWatch;
