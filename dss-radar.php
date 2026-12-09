<?php
/**
 * Plugin Name:       DSS Opportunity Radar
 * Description:       Tenders and opportunities board for Dynamic Smart Systems. By Pentarch Systems.
 * Version:           1.0.0
 * Author:            Pentarch Systems
 * Requires PHP:      7.4
 * Update URI:        https://github.com/Carolnjue/dss-radar
 */
defined( 'ABSPATH' ) || exit;
define( 'DSS_Radar_FILE', __FILE__ );
require_once __DIR__ . '/includes/class-updater.php';
require_once __DIR__ . '/includes/class-app.php';
require_once __DIR__ . '/includes/class-store.php';
DSS_Radar_Updater::init( __FILE__ );
DSS_Radar_App::init();
register_activation_hook( __FILE__, array( 'DSS_Radar_Store', 'install' ) );
