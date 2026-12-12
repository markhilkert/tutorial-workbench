#![no_std]

use core::panic::PanicInfo;

#[panic_handler]
fn panic(_: &PanicInfo) -> ! {
    loop {}
}

#[unsafe(no_mangle)]
pub extern "C" fn input_clear() {}

#[unsafe(no_mangle)]
pub extern "C" fn input_push(_: u32) {}

#[unsafe(no_mangle)]
pub extern "C" fn run_sql() {}

#[unsafe(no_mangle)]
pub extern "C" fn reset_db() {}

#[unsafe(no_mangle)]
pub extern "C" fn output_len() -> usize {
    1024 * 1024 + 1
}

#[unsafe(no_mangle)]
pub extern "C" fn output_byte(_: usize) -> u32 {
    unreachable!()
}
