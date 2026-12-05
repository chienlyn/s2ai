//! Owned Windows subprocess isolation shared by optional implementations.
// Windows Job closes the entire owned process tree if the app or task exits.
pub struct Job(windows::Win32::Foundation::HANDLE);
unsafe impl Send for Job {}
impl Job {
    pub fn attach(child: &tokio::process::Child) -> Result<Self, String> {
        use windows::Win32::{Foundation::{CloseHandle, HANDLE}, System::JobObjects::*};
        unsafe {
            let handle = CreateJobObjectW(None, None).map_err(|e| e.to_string())?;
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let result = SetInformationJobObject(handle, JobObjectExtendedLimitInformation,
                &info as *const _ as *const _, std::mem::size_of_val(&info) as u32)
                .and_then(|_| AssignProcessToJobObject(handle, HANDLE(child.raw_handle().unwrap())));
            if let Err(e) = result { let _ = CloseHandle(handle); return Err(format!("子进程隔离失败：{e}")); }
            Ok(Self(handle))
        }
    }
}
impl Drop for Job {
    fn drop(&mut self) { unsafe { let _ = windows::Win32::Foundation::CloseHandle(self.0); } }
}
